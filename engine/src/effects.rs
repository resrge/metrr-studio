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
}

impl Default for EffectDesc {
    fn default() -> Self {
        Self { kind: String::new(), enabled: true, p: Vec::new(), c: Vec::new(), mask: String::new(), code: String::new(), adjust: Vec::new() }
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
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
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
        self.queue.submit(Some(encoder.finish()));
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
            "posterize", "dither", "ntsc", "interlace", "displace", "gradient", "noise",
        ] {
            for p in passes_for(kind).unwrap() {
                assert!(module.entry_points.iter().any(|e| e.name == p.entry), "{kind}: no entry point {}", p.entry);
            }
        }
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
