//! Effects on sources: colour, shader effects, masks, stroke/glow/shadow, blur, pixelate, retro
//! looks, noise displacement, plus GPU-generated sources (gradient, noise).
//!
//! An item with effects is first drawn on its own into an offscreen texture the size it's shown
//! at (plus padding for glows and shadows), the effects run one after another on that texture,
//! and the result is drawn on the canvas in the item's place. Items without effects cost nothing
//! extra, and an effect's shader is only compiled the first time something uses it.

use std::collections::HashMap;

use bytemuck::{Pod, Zeroable};
use serde::Deserialize;

use crate::effects_wgsl::{custom_wgsl, EFFECTS_WGSL};

/// One effect on an item, as the UI sends it.
#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct EffectDesc {
    pub kind: String,
    pub enabled: bool,
    /// Parameters, by position (see each shader in effects_wgsl.rs).
    pub p: Vec<f32>,
    /// Colours as "#rrggbb" / "#rrggbbaa".
    pub c: Vec<String>,
    /// Masks: the item whose picture is the mask.
    pub mask: String,
    /// Custom shader: the body of `effect(uv, color)`.
    pub code: String,
    /// Mask "colour-correct inside": brightness, contrast, saturation, hue°.
    pub adjust: Vec<f32>,
    /// LUT: the .cube file.
    pub file: String,
}

impl Default for EffectDesc {
    fn default() -> Self {
        Self { kind: String::new(), enabled: true, p: Vec::new(), c: Vec::new(), mask: String::new(), code: String::new(), adjust: Vec::new(), file: String::new() }
    }
}

/// Biggest working texture (each side); bigger items are processed at a reduced scale.
const MAX_SIDE: f32 = 4096.0;
/// Most passes one frame can run (uniform slots).
const MAX_PASSES: usize = 512;
const UNIFORM_STRIDE: u64 = 256;

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable, Default)]
struct Uniforms {
    size: [f32; 2],
    inv: [f32; 2],
    pad: f32,
    k: f32,
    time: f32,
    mode: f32,
    rect: [f32; 4],
    p: [f32; 16],
    c: [[f32; 4]; 4],
}

/// Where a pass reads from.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Src {
    /// The result so far.
    Cur,
    /// The picture as it was before this effect.
    Orig,
    /// Scratch texture 0/1 (blur halves).
    Tmp(usize),
    /// The mask item's own texture.
    Mask,
    /// The LUT effect's table (its .cube as a strip of slices).
    Lut,
    /// Background removal: the newest person mask for this source.
    Seg,
}

/// Where a pass writes.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Dst {
    Next,
    Tmp(usize),
}

#[derive(Clone, Debug)]
struct Pass {
    entry: String,
    input: Src,
    aux: Src,
    out: Dst,
    mode: f32,
}

/// Every effect kind the engine knows, its passes, and whether it is a generator.
fn passes_for(kind: &str) -> Option<Vec<Pass>> {
    let one = |entry: &str| vec![Pass { entry: entry.into(), input: Src::Cur, aux: Src::Cur, out: Dst::Next, mode: 0.0 }];
    let blur2 = |entry: &str| {
        vec![
            Pass { entry: entry.into(), input: Src::Cur, aux: Src::Cur, out: Dst::Tmp(0), mode: 0.0 },
            Pass { entry: entry.into(), input: Src::Tmp(0), aux: Src::Cur, out: Dst::Next, mode: 1.0 },
        ]
    };
    // Glow / shadow: blur the alpha into Tmp(1), then combine with the picture.
    let alpha_then = |entry: &str| {
        vec![
            Pass { entry: "fx_alphablur".into(), input: Src::Cur, aux: Src::Cur, out: Dst::Tmp(0), mode: 0.0 },
            Pass { entry: "fx_alphablur".into(), input: Src::Tmp(0), aux: Src::Cur, out: Dst::Tmp(1), mode: 1.0 },
            Pass { entry: entry.into(), input: Src::Orig, aux: Src::Tmp(1), out: Dst::Next, mode: 0.0 },
        ]
    };
    Some(match kind {
        "color" => one("fx_color"),
        "chromakey" => one("fx_chromakey"),
        "lut" => vec![Pass { entry: "fx_lut".into(), input: Src::Cur, aux: Src::Lut, out: Dst::Next, mode: 0.0 }],
        // Background removal: a small copy of the picture goes to the segmenter (fx_segprep, read
        // back after the frame), and the newest mask cuts the picture out.
        "bgremove" => vec![Pass { entry: "fx_bgremove".into(), input: Src::Cur, aux: Src::Seg, out: Dst::Next, mode: 0.0 }],
        "rainbow" | "wobble" | "scanlines" | "chroma" | "glitch" | "kaleido" | "swirl" | "ripple" | "neon" | "invert" | "sepia" | "thermal"
        | "nightvision" | "vignette" | "fisheye" | "shake" | "motion" | "zoomblur" | "pixelate" | "stroke" | "crt" | "vhs" | "matrix"
        | "posterize" | "dither" | "ntsc" | "interlace" | "displace" => one(&format!("fx_{kind}")),
        "mask" => vec![Pass { entry: "fx_mask".into(), input: Src::Cur, aux: Src::Mask, out: Dst::Next, mode: 0.0 }],
        "blur" | "tiltshift" => blur2("fx_blur"),
        "glow" => alpha_then("fx_glow"),
        "shadow" => alpha_then("fx_shadow"),
        "custom" => one("fx_custom"),
        "gradient" => one("gen_gradient"),
        "noise" => one("gen_noise"),
        _ => return None,
    })
}

/// Extra room around the picture this effect draws into (on-screen pixels).
fn padding(e: &EffectDesc) -> f32 {
    let p = |i: usize| e.p.get(i).copied().unwrap_or(0.0);
    match e.kind.as_str() {
        "glow" if p(0) < 0.5 => p(1) * 1.2,
        "shadow" => p(0).abs().max(p(1).abs()) + p(2) * 1.2,
        "stroke" if p(0) < 0.5 || p(0) > 1.5 => p(1) + 1.0,
        _ => 0.0,
    }
}

fn parse_color(s: &str) -> [f32; 4] {
    let h = s.trim().trim_start_matches('#');
    let v = |i: usize| u8::from_str_radix(h.get(i..i + 2).unwrap_or("ff"), 16).unwrap_or(255) as f32 / 255.0;
    if h.len() >= 6 {
        [v(0), v(2), v(4), if h.len() >= 8 { v(6) } else { 1.0 }]
    } else {
        [1.0, 1.0, 1.0, 1.0]
    }
}

/// Check a custom shader without a GPU: None if it compiles, else the error (first lines).
pub fn check_custom(code: &str) -> Option<String> {
    let src = custom_wgsl(code);
    let err = match naga::front::wgsl::parse_str(&src) {
        Err(e) => e.emit_to_string(&src),
        Ok(m) => match naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::empty()).validate(&m) {
            Err(e) => format!("{e:?}"),
            Ok(_) => return None,
        },
    };
    Some(err.lines().take(6).collect::<Vec<_>>().join("\n"))
}

/// A working texture.
pub struct FxTex {
    _texture: wgpu::Texture,
    view: wgpu::TextureView,
    width: u32,
    height: u32,
    /// For drawing the result on the canvas (the compositor's texture layout).
    pub bind_group: wgpu::BindGroup,
    used: u64,
    busy: bool,
}

/// What an item's effects produced: the texture to draw, its size, and the padding added.
pub struct FxResult {
    pub tex: usize,
    pub width: f32,
    pub height: f32,
    /// On-screen pixels per working pixel (1 unless the item is huge).
    pub scale: f32,
}

/// One item's effect job.
pub struct FxJob<'a> {
    pub source: &'a wgpu::Texture,
    pub source_width: f32,
    pub source_height: f32,
    pub transform: &'a crate::scene::Transform,
    /// 0 straight alpha, 1 opaque, 2 premultiplied.
    pub alpha_mode: f32,
    pub effects: &'a [EffectDesc],
    pub mask: Option<&'a wgpu::Texture>,
    /// Rounded corners (on-screen pixels), applied before the effects.
    pub radius: f32,
}

/// A .cube LUT as a texture: N slices of N×N side by side (blue picks the slice).
struct Lut {
    _texture: wgpu::Texture,
    view: wgpu::TextureView,
    size: u32,
}

/// Read a .cube file (Adobe / Resolve 3D LUT) into RGBA bytes laid out as N slices of N×N.
fn parse_cube(text: &str) -> Result<(u32, Vec<u8>), String> {
    let mut size = 0usize;
    let (mut lo, mut hi) = ([0.0f32; 3], [1.0f32; 3]);
    let mut values: Vec<[f32; 3]> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let head = parts.next().unwrap_or("");
        let nums = |p: std::str::SplitWhitespace<'_>| -> Vec<f32> { p.filter_map(|v| v.parse().ok()).collect() };
        match head {
            "LUT_3D_SIZE" => size = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0),
            "LUT_1D_SIZE" => return Err("1D LUTs aren't supported; use a 3D .cube".into()),
            "DOMAIN_MIN" => lo.copy_from_slice(&nums(parts).get(..3).ok_or("Bad DOMAIN_MIN")?.to_vec()),
            "DOMAIN_MAX" => hi.copy_from_slice(&nums(parts).get(..3).ok_or("Bad DOMAIN_MAX")?.to_vec()),
            "TITLE" | "LUT_3D_INPUT_RANGE" => {}
            _ => {
                if let (Ok(r), Some(g), Some(b)) = (head.parse::<f32>(), parts.next().and_then(|v| v.parse::<f32>().ok()), parts.next().and_then(|v| v.parse::<f32>().ok())) {
                    values.push([r, g, b]);
                }
            }
        }
    }
    if !(2..=128).contains(&size) {
        return Err("Not a 3D .cube LUT (no LUT_3D_SIZE between 2 and 128)".into());
    }
    if values.len() < size * size * size {
        return Err(format!("The .cube has {} entries; a {size}³ LUT needs {}", values.len(), size * size * size));
    }
    let n = size;
    let mut out = vec![255u8; n * n * n * 4];
    // .cube order: red changes fastest, then green, then blue. Texture: x = b·N + r, y = g.
    for b in 0..n {
        for g in 0..n {
            for r in 0..n {
                let v = values[r + g * n + b * n * n];
                let i = ((g * n * n) + b * n + r) * 4;
                for c in 0..3 {
                    let t = ((v[c] - lo[c]) / (hi[c] - lo[c]).max(1e-6)).clamp(0.0, 1.0);
                    out[i + c] = (t * 255.0).round() as u8;
                }
            }
        }
    }
    Ok((n as u32, out))
}

/// Background removal for one source: its mask texture, and the readback of its small copy.
struct Seg {
    mask_tex: wgpu::Texture,
    mask_view: wgpu::TextureView,
    staging: wgpu::Buffer,
    /// 0 idle, 1 copy submitted (waiting to map), 2 mapped and ready to read.
    state: std::sync::Arc<std::sync::atomic::AtomicU8>,
    shared: std::sync::Arc<crate::segment::SegShared>,
    used: u64,
}

pub struct Effects {
    device: wgpu::Device,
    queue: wgpu::Queue,
    draw_layout: wgpu::BindGroupLayout,
    layout: wgpu::BindGroupLayout,
    pipeline_layout: wgpu::PipelineLayout,
    module: Option<wgpu::ShaderModule>,
    pipelines: HashMap<String, wgpu::RenderPipeline>,
    custom: HashMap<String, Result<wgpu::RenderPipeline, String>>,
    sampler: wgpu::Sampler,
    uniforms: wgpu::Buffer,
    blank: wgpu::TextureView,
    pub pool: Vec<FxTex>,
    frame: u64,
    /// Errors from custom shaders, by code, for the UI.
    pub errors: HashMap<String, String>,
    /// LUTs by file path (None: couldn't be read; see `errors`).
    luts: HashMap<String, Option<Lut>>,
    /// Background removal, per source texture.
    segs: HashMap<wgpu::Texture, Seg>,
    /// This frame's small copies to read back: (working texture, source texture).
    seg_reads: Vec<(usize, wgpu::Texture)>,
}

impl Effects {
    pub fn new(device: &wgpu::Device, queue: &wgpu::Queue, draw_layout: &wgpu::BindGroupLayout, sampler: &wgpu::Sampler) -> Self {
        let tex_entry = |binding| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        };
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("effects"),
            entries: &[
                tex_entry(0),
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
                tex_entry(2),
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: wgpu::BufferSize::new(std::mem::size_of::<Uniforms>() as u64),
                    },
                    count: None,
                },
            ],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: Some("effects"), bind_group_layouts: &[Some(&layout)], immediate_size: 0 });
        let uniforms = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("effects"),
            size: UNIFORM_STRIDE * MAX_PASSES as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let blank = device
            .create_texture(&wgpu::TextureDescriptor {
                label: Some("blank"),
                size: wgpu::Extent3d { width: 1, height: 1, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            })
            .create_view(&Default::default());
        Self {
            device: device.clone(),
            queue: queue.clone(),
            draw_layout: draw_layout.clone(),
            layout,
            pipeline_layout,
            module: None,
            pipelines: HashMap::new(),
            custom: HashMap::new(),
            sampler: sampler.clone(),
            uniforms,
            blank,
            pool: Vec::new(),
            frame: 0,
            errors: HashMap::new(),
            luts: HashMap::new(),
            segs: HashMap::new(),
            seg_reads: Vec::new(),
        }
    }

    /// The LUT for `path`, loaded the first time it's used.
    fn lut(&mut self, path: &str) -> Option<(wgpu::TextureView, u32)> {
        if !self.luts.contains_key(path) {
            let loaded = std::fs::read_to_string(path).map_err(|e| format!("Couldn't read the LUT: {e}")).and_then(|t| parse_cube(&t));
            let lut = match loaded {
                Ok((n, bytes)) => {
                    let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                        label: Some("lut"),
                        size: wgpu::Extent3d { width: n * n, height: n, depth_or_array_layers: 1 },
                        mip_level_count: 1,
                        sample_count: 1,
                        dimension: wgpu::TextureDimension::D2,
                        format: wgpu::TextureFormat::Rgba8Unorm,
                        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                        view_formats: &[],
                    });
                    self.queue.write_texture(
                        wgpu::TexelCopyTextureInfo { texture: &texture, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                        &bytes,
                        wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(n * n * 4), rows_per_image: Some(n) },
                        wgpu::Extent3d { width: n * n, height: n, depth_or_array_layers: 1 },
                    );
                    let view = texture.create_view(&Default::default());
                    self.errors.remove(path);
                    Some(Lut { _texture: texture, view, size: n })
                }
                Err(e) => {
                    self.errors.insert(path.to_string(), e);
                    None
                }
            };
            self.luts.insert(path.to_string(), lut);
        }
        self.luts.get(path).and_then(|l| l.as_ref()).map(|l| (l.view.clone(), l.size))
    }

    /// Forget a LUT so it's read again (the file changed).
    #[allow(dead_code)]
    pub fn reload_lut(&mut self, path: &str) {
        self.luts.remove(path);
    }

    /// Background removal state for a source (made the first time).
    fn seg(&mut self, source: &wgpu::Texture) -> &mut Seg {
        let frame = self.frame;
        if !self.segs.contains_key(source) {
            let n = crate::segment::SIZE;
            let mask_tex = self.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("seg-mask"),
                size: wgpu::Extent3d { width: n, height: n, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::R8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            // Until the first mask arrives, keep the whole picture.
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo { texture: &mask_tex, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                &vec![255u8; (n * n) as usize],
                wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(n), rows_per_image: Some(n) },
                wgpu::Extent3d { width: n, height: n, depth_or_array_layers: 1 },
            );
            let mask_view = mask_tex.create_view(&Default::default());
            let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("seg-readback"),
                size: u64::from(n * n * 4),
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            });
            self.segs.insert(
                source.clone(),
                Seg { mask_tex, mask_view, staging, state: Default::default(), shared: Default::default(), used: frame },
            );
        }
        let s = self.segs.get_mut(source).expect("just made");
        s.used = frame;
        s
    }

    /// Background removal, start of a frame: hand finished readbacks to the segmenter and upload
    /// new masks.
    fn seg_frame(&mut self) {
        use std::sync::atomic::Ordering;
        let frame = self.frame;
        // Sources gone for a few seconds: drop their state.
        self.segs.retain(|_, s| frame - s.used < 300 || s.state.load(Ordering::Acquire) == 1);
        if self.segs.is_empty() {
            return;
        }
        let _ = self.device.poll(wgpu::PollType::Poll);
        let n = crate::segment::SIZE;
        for s in self.segs.values() {
            if s.state.load(Ordering::Acquire) == 2 {
                let bytes = s.staging.slice(..).get_mapped_range().map(|v| v.to_vec()).unwrap_or_default();
                s.staging.unmap();
                s.state.store(0, Ordering::Release);
                crate::segment::submit(bytes, s.shared.clone());
            }
            let fresh = s.shared.mask.lock().ok().and_then(|mut m| m.take());
            if let Some(mask) = fresh {
                self.queue.write_texture(
                    wgpu::TexelCopyTextureInfo { texture: &s.mask_tex, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                    &mask,
                    wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(n), rows_per_image: Some(n) },
                    wgpu::Extent3d { width: n, height: n, depth_or_array_layers: 1 },
                );
            }
        }
    }

    fn make_pipeline(&self, module: &wgpu::ShaderModule, entry: &str) -> wgpu::RenderPipeline {
        self.device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(entry),
            layout: Some(&self.pipeline_layout),
            vertex: wgpu::VertexState { module, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba8Unorm, blend: None, write_mask: wgpu::ColorWrites::ALL })],
            }),
            multiview_mask: None,
            cache: None,
        })
    }

    /// The pipeline for a built-in entry point, compiled on first use.
    fn pipeline(&mut self, entry: &str) -> &wgpu::RenderPipeline {
        if !self.pipelines.contains_key(entry) {
            if self.module.is_none() {
                self.module = Some(self.device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("effects"), source: wgpu::ShaderSource::Wgsl(EFFECTS_WGSL.into()) }));
            }
            let module = self.module.as_ref().expect("module").clone();
            let p = self.make_pipeline(&module, entry);
            self.pipelines.insert(entry.to_string(), p);
        }
        &self.pipelines[entry]
    }

    /// A custom shader's pipeline (compiled once per distinct code; errors are kept, not thrown).
    fn custom_pipeline(&mut self, code: &str) -> Option<wgpu::RenderPipeline> {
        if !self.custom.contains_key(code) {
            // Validate first: a bad shader must not take the engine down.
            let result = match check_custom(code) {
                Some(e) => Err(e),
                None => {
                    let src = custom_wgsl(code);
                    let module = self.device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("custom"), source: wgpu::ShaderSource::Wgsl(src.into()) });
                    Ok(self.make_pipeline(&module, "fx_custom"))
                }
            };
            match &result {
                Err(e) => {
                    self.errors.insert(code.to_string(), e.clone());
                }
                Ok(_) => {
                    self.errors.remove(code);
                }
            }
            self.custom.insert(code.to_string(), result);
        }
        self.custom.get(code).and_then(|r| r.as_ref().ok()).cloned()
    }

    fn alloc(&mut self, width: u32, height: u32) -> usize {
        let frame = self.frame;
        if let Some(i) = self.pool.iter().position(|t| !t.busy && t.width == width && t.height == height) {
            self.pool[i].busy = true;
            self.pool[i].used = frame;
            return i;
        }
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("effect"),
            size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&Default::default());
        let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("effect-draw"),
            layout: &self.draw_layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.sampler) },
            ],
        });
        self.pool.push(FxTex { _texture: texture, view, width, height, bind_group, used: frame, busy: true });
        self.pool.len() - 1
    }

    /// Start a frame: every working texture is free again; ones unused for a while are dropped.
    /// (Indices from earlier frames are invalid after this.)
    pub fn begin_frame(&mut self) {
        self.frame += 1;
        let frame = self.frame;
        self.pool.retain(|t| frame - t.used < 180);
        for t in &mut self.pool {
            t.busy = false;
        }
    }

    /// Run every job's effects. Returns one result per job (None: nothing to do or not possible).
    pub fn run(&mut self, jobs: &[FxJob<'_>], time: f32) -> Vec<Option<FxResult>> {
        let mut out = Vec::with_capacity(jobs.len());
        self.seg_frame();
        self.seg_reads.clear();
        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("effects") });
        let mut uniforms: Vec<Uniforms> = Vec::new();
        // (pipeline, input view, aux view, output view, uniform slot)
        let mut draws: Vec<(wgpu::RenderPipeline, wgpu::TextureView, wgpu::TextureView, usize, usize)> = Vec::new();
        for job in jobs {
            out.push(self.plan(job, time, &mut uniforms, &mut draws));
        }
        if draws.is_empty() {
            return out;
        }
        let bytes: Vec<u8> = uniforms
            .iter()
            .flat_map(|u| {
                let mut b = bytemuck::bytes_of(u).to_vec();
                b.resize(UNIFORM_STRIDE as usize, 0);
                b
            })
            .collect();
        self.queue.write_buffer(&self.uniforms, 0, &bytes);
        for (pipeline, input, aux, target, slot) in &draws {
            let bg = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("effect-pass"),
                layout: &self.layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(input) },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                    wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(aux) },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &self.uniforms,
                            offset: 0,
                            size: wgpu::BufferSize::new(std::mem::size_of::<Uniforms>() as u64),
                        }),
                    },
                ],
            });
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("effect"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.pool[*target].view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &bg, &[(*slot as u64 * UNIFORM_STRIDE) as u32]);
            pass.draw(0..3, 0..1);
        }
        // Background removal: copy each small picture out, to map once the GPU is done.
        let n = crate::segment::SIZE;
        let reads = std::mem::take(&mut self.seg_reads);
        for (tex, source) in &reads {
            let Some(s) = self.segs.get(source) else { continue };
            encoder.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo { texture: &self.pool[*tex]._texture, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                wgpu::TexelCopyBufferInfo { buffer: &s.staging, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(n * 4), rows_per_image: Some(n) } },
                wgpu::Extent3d { width: n, height: n, depth_or_array_layers: 1 },
            );
        }
        self.queue.submit(Some(encoder.finish()));
        for (tex, source) in reads {
            self.pool[tex].busy = false;
            let Some(s) = self.segs.get(&source) else { continue };
            let state = s.state.clone();
            s.staging.slice(..).map_async(wgpu::MapMode::Read, move |r| {
                state.store(if r.is_ok() { 2 } else { 0 }, std::sync::atomic::Ordering::Release);
            });
        }
        out
    }

    fn plan(
        &mut self,
        job: &FxJob<'_>,
        time: f32,
        uniforms: &mut Vec<Uniforms>,
        draws: &mut Vec<(wgpu::RenderPipeline, wgpu::TextureView, wgpu::TextureView, usize, usize)>,
    ) -> Option<FxResult> {
        let effects: Vec<&EffectDesc> = job.effects.iter().filter(|e| e.enabled && passes_for(&e.kind).is_some()).collect();
        if effects.is_empty() {
            return None;
        }
        let t = job.transform;
        let cw = (job.source_width - t.crop_left - t.crop_right).max(1.0);
        let ch = (job.source_height - t.crop_top - t.crop_bottom).max(1.0);
        let (dw, dh) = (cw * t.scale_x.abs(), ch * t.scale_y.abs());
        if dw < 1.0 || dh < 1.0 {
            return None;
        }
        let pad_screen: f32 = effects.iter().map(|e| padding(e)).fold(0.0, f32::max).clamp(0.0, 400.0);
        let k = (MAX_SIDE / (dw + 2.0 * pad_screen)).min(MAX_SIDE / (dh + 2.0 * pad_screen)).min(1.0);
        let pad = (pad_screen * k).ceil();
        let w = ((dw * k).round() + 2.0 * pad).max(2.0) as u32;
        let h = ((dh * k).round() + 2.0 * pad).max(2.0) as u32;
        if uniforms.len() + effects.len() * 3 + 1 >= MAX_PASSES {
            return None;
        }

        let base = Uniforms { size: [w as f32, h as f32], inv: [1.0 / w as f32, 1.0 / h as f32], pad, k, time, ..Default::default() };
        let source_view = job.source.create_view(&Default::default());
        let mask_view = job.mask.map(|m| m.create_view(&Default::default()));
        let mut cur = self.alloc(w, h);
        let generator = matches!(effects[0].kind.as_str(), "gradient" | "noise");
        if !generator {
            // The source, cropped, into the working texture.
            let sw = job.source_width.max(1.0);
            let sh = job.source_height.max(1.0);
            let mut u = base;
            u.rect = [t.crop_left / sw, t.crop_top / sh, 1.0 - t.crop_right / sw, 1.0 - t.crop_bottom / sh];
            u.mode = job.alpha_mode;
            u.p[0] = job.radius.max(0.0) * k;
            let slot = uniforms.len();
            uniforms.push(u);
            let pipeline = self.pipeline("fx_prep").clone();
            draws.push((pipeline, source_view.clone(), self.blank.clone(), cur, slot));
        }
        let mut tmp: [Option<usize>; 2] = [None, None];
        for e in effects {
            let Some(passes) = passes_for(&e.kind) else { continue };
            let orig = cur;
            let mut next: Option<usize> = None;
            let mut u = base;
            for (i, v) in e.p.iter().take(16).enumerate() {
                u.p[i] = *v;
            }
            for (i, c) in e.c.iter().take(4).enumerate() {
                u.c[i] = parse_color(c);
            }
            if e.kind == "mask" {
                let a = |i: usize, d: f32| e.adjust.get(i).copied().unwrap_or(d);
                u.c[0] = [a(0, 0.0), a(1, 1.0) - 1.0, a(2, 1.0) - 1.0, a(3, 0.0) / 360.0];
            }
            // A generator paints the source's own area (rounded corners via rect.x).
            if matches!(e.kind.as_str(), "gradient" | "noise") {
                u.rect = [job.radius.max(0.0) * k, 0.0, 0.0, 0.0];
            }
            // Tilt-shift is the blur with its focus band switched on: p = [centre, band, radius, feather].
            if e.kind == "tiltshift" {
                let q = |i: usize| e.p.get(i).copied().unwrap_or(0.0);
                u.p = [0.0; 16];
                u.p[1] = q(2);
                u.p[2] = 1.0;
                u.p[3] = q(0);
                u.p[4] = q(1);
                u.p[5] = q(3).max(0.01);
            }
            // LUT: the table, and its size in p[15] (no table: the effect is skipped).
            let mut lut_view: Option<wgpu::TextureView> = None;
            if e.kind == "lut" {
                match self.lut(&e.file) {
                    Some((view, size)) => {
                        u.p[15] = size as f32;
                        lut_view = Some(view);
                    }
                    None => continue,
                }
            }
            // Background removal: a small copy for the segmenter (unless one is still on its way),
            // then the newest mask.
            let mut seg_view: Option<wgpu::TextureView> = None;
            if e.kind == "bgremove" {
                let idle = self.seg(job.source).state.load(std::sync::atomic::Ordering::Acquire) == 0;
                if idle && !self.seg_reads.iter().any(|(_, s)| s == job.source) {
                    let n = crate::segment::SIZE;
                    let small = self.alloc(n, n);
                    let mut su = base;
                    su.size = [n as f32, n as f32];
                    su.inv = [1.0 / n as f32, 1.0 / n as f32];
                    let slot = uniforms.len();
                    uniforms.push(su);
                    let pipeline = self.pipeline("fx_segprep").clone();
                    draws.push((pipeline, self.pool[orig].view.clone(), self.blank.clone(), small, slot));
                    self.seg_reads.push((small, job.source.clone()));
                }
                seg_view = Some(self.seg(job.source).mask_view.clone());
            }
            let custom = if e.kind == "custom" {
                match self.custom_pipeline(&e.code) {
                    Some(p) => Some(p),
                    None => continue,
                }
            } else {
                None
            };
            for pass in passes {
                let pipeline = match &custom {
                    Some(p) => p.clone(),
                    None => self.pipeline(&pass.entry).clone(),
                };
                let target = match pass.out {
                    Dst::Next => match next {
                        Some(n) => n,
                        None => {
                            let n = self.alloc(w, h);
                            next = Some(n);
                            n
                        }
                    },
                    Dst::Tmp(i) => match tmp[i] {
                        Some(t) => t,
                        None => {
                            let t = self.alloc(w, h);
                            tmp[i] = Some(t);
                            t
                        }
                    },
                };
                let view = |src: Src| -> wgpu::TextureView {
                    match src {
                        Src::Cur | Src::Orig => self.pool[orig].view.clone(),
                        Src::Tmp(i) => tmp[i].map(|t| self.pool[t].view.clone()).unwrap_or_else(|| self.blank.clone()),
                        Src::Mask => mask_view.clone().unwrap_or_else(|| self.blank.clone()),
                        Src::Lut => lut_view.clone().unwrap_or_else(|| self.blank.clone()),
                        Src::Seg => seg_view.clone().unwrap_or_else(|| self.blank.clone()),
                    }
                };
                let (input, aux) = (view(pass.input), view(pass.aux));
                let mut pu = u;
                pu.mode = pass.mode;
                let slot = uniforms.len();
                uniforms.push(pu);
                draws.push((pipeline, input, aux, target, slot));
            }
            if let Some(n) = next {
                // Passes run in order, so the previous picture's texture is free for whatever
                // comes later this frame.
                self.pool[orig].busy = false;
                cur = n;
            }
        }
        for t in tmp.into_iter().flatten() {
            self.pool[t].busy = false;
        }
        Some(FxResult { tex: cur, width: w as f32, height: h as f32, scale: 1.0 / k })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_effect_shader_compiles() {
        // The whole library, checked the way wgpu would (naga), without a GPU.
        let module = naga::front::wgsl::parse_str(EFFECTS_WGSL).unwrap_or_else(|e| panic!("{}", e.emit_to_string(EFFECTS_WGSL)));
        naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::empty())
            .validate(&module)
            .unwrap_or_else(|e| panic!("{e:?}"));
        // Every kind the UI can send has its entry points.
        for kind in [
            "color", "rainbow", "wobble", "scanlines", "chroma", "glitch", "kaleido", "swirl", "ripple", "neon", "invert", "sepia", "thermal", "nightvision",
            "vignette", "fisheye", "shake", "mask", "blur", "tiltshift", "motion", "zoomblur", "pixelate", "stroke", "glow", "shadow", "crt", "vhs", "matrix",
            "posterize", "dither", "ntsc", "interlace", "displace", "gradient", "noise", "chromakey", "lut", "bgremove",
        ] {
            for p in passes_for(kind).unwrap() {
                assert!(module.entry_points.iter().any(|e| e.name == p.entry), "{kind}: no entry point {}", p.entry);
            }
        }
    }

    #[test]
    fn cube_luts_are_read_into_slices() {
        // 2³ identity: red fastest, then green, then blue.
        let mut text = String::from("# comment\nTITLE \"id\"\nLUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1\n");
        for b in 0..2 {
            for g in 0..2 {
                for r in 0..2 {
                    text.push_str(&format!("{r}.0 {g}.0 {b}.0\n"));
                }
            }
        }
        let (n, px) = parse_cube(&text).unwrap();
        assert_eq!(n, 2);
        assert_eq!(px.len(), 2 * 2 * 2 * 4);
        // Texture (x = b·N + r, y = g): pixel x=3 (b=1, r=1), y=1 (g=1) is white.
        let at = |x: usize, y: usize| &px[(y * 4 + x) * 4..(y * 4 + x) * 4 + 3];
        assert_eq!(at(3, 1), &[255, 255, 255]);
        assert_eq!(at(1, 0), &[255, 0, 0], "b=0, r=1, g=0: red");
        assert_eq!(at(2, 0), &[0, 0, 255], "b=1, r=0, g=0: blue");
        assert!(parse_cube("LUT_1D_SIZE 16\n").is_err());
        assert!(parse_cube("LUT_3D_SIZE 4\n0 0 0\n").is_err(), "too few entries");
    }

    #[test]
    fn custom_shaders_compile_or_report() {
        let good = custom_wgsl("return vec4<f32>(1.0 - color.rgb, color.a);");
        assert!(naga::front::wgsl::parse_str(&good).is_ok());
        let bad = custom_wgsl("return nope;");
        assert!(naga::front::wgsl::parse_str(&bad).is_err());
    }

    #[test]
    fn glows_and_shadows_get_room() {
        let glow = EffectDesc { kind: "glow".into(), enabled: true, p: vec![0.0, 20.0, 1.0], ..Default::default() };
        assert_eq!(padding(&glow), 24.0);
        let inner = EffectDesc { kind: "glow".into(), enabled: true, p: vec![1.0, 20.0, 1.0], ..Default::default() };
        assert_eq!(padding(&inner), 0.0);
        let shadow = EffectDesc { kind: "shadow".into(), enabled: true, p: vec![10.0, -15.0, 10.0, 0.5], ..Default::default() };
        assert_eq!(padding(&shadow), 27.0);
    }
}
