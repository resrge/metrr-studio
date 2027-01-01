//! GPU compositor (wgpu).
//!
//! Draws a scene's items into a canvas texture at the canvas resolution, then derives:
//!   - a small RGBA preview image for the UI,
//!   - NV12 planes (BT.709, limited range) for the video encoders, converted on the GPU,
//!   - an RGBA image of the full canvas for screenshots.
//!
//! During a scene transition both scenes are drawn into offscreen textures and then combined on
//! the canvas (fade, slide, swipe, or a stinger video on top).
//!
//! Each item is one textured quad. Position, scale, rotation and crop are resolved on the CPU
//! into four corners plus a UV rectangle, so the shader stays trivial.

use std::collections::HashMap;
use std::sync::mpsc;

use bytemuck::{Pod, Zeroable};

use crate::effects::{Effects, FxJob, FxResult};
use crate::scene::Transform;

const SHADER: &str = r#"
struct VOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) opaque: f32,
    @location(2) alpha: f32,
    // Rounded corners: position in the box from its centre, and (half width, half height, radius).
    @location(3) local: vec2<f32>,
    @location(4) round: vec3<f32>,
};

@vertex
fn vs(@location(0) pos: vec2<f32>, @location(1) uv: vec2<f32>, @location(2) opaque: f32, @location(3) alpha: f32,
      @location(4) local: vec2<f32>, @location(5) round: vec3<f32>) -> VOut {
    var o: VOut;
    o.pos = vec4<f32>(pos, 0.0, 1.0);
    o.uv = uv;
    o.opaque = opaque;
    o.alpha = alpha;
    o.local = local;
    o.round = round;
    return o;
}

/// 1 inside the rounded box, 0 outside, smooth over about a pixel at the edge.
fn corner_mask(i: VOut) -> f32 {
    let r = i.round.z;
    if (r <= 0.0) { return 1.0; }
    let half = i.round.xy;
    let k = abs(i.local) - half + vec2<f32>(r);
    let dist = length(max(k, vec2<f32>(0.0))) + min(max(k.x, k.y), 0.0) - r;
    let aa = max(fwidth(dist), 0.0001);
    return clamp(0.5 - dist / aa, 0.0, 1.0);
}

@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;

@fragment
fn fs(i: VOut) -> @location(0) vec4<f32> {
    let c = textureSample(tex, samp, i.uv);
    let a = i.alpha * corner_mask(i);
    // 1 = opaque capture, 2 = premultiplied alpha (web pages), 0 = straight alpha.
    if (i.opaque > 1.5) {
        let rgb = select(vec3<f32>(0.0), c.rgb / max(c.a, 0.0001), c.a > 0.0);
        return vec4<f32>(rgb, c.a * a);
    }
    if (i.opaque > 0.5) {
        return vec4<f32>(c.rgb, a);
    }
    return vec4<f32>(c.rgb, c.a * a);
}

// BT.709, limited ("TV") range, on gamma-encoded R'G'B' as video expects.
@fragment
fn fs_y(i: VOut) -> @location(0) vec4<f32> {
    let c = textureSample(tex, samp, i.uv).rgb;
    let y = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
    return vec4<f32>((16.0 + 219.0 * y) / 255.0, 0.0, 0.0, 1.0);
}

// Drawn at half size: each output pixel samples the middle of a 2x2 block, so linear filtering
// averages the four pixels (standard 4:2:0 chroma).
@fragment
fn fs_uv(i: VOut) -> @location(0) vec4<f32> {
    let c = textureSample(tex, samp, i.uv).rgb;
    let u = dot(c, vec3<f32>(-0.114572, -0.385428, 0.5));
    let v = dot(c, vec3<f32>(0.5, -0.454153, -0.045847));
    return vec4<f32>((128.0 + 224.0 * u) / 255.0, (128.0 + 224.0 * v) / 255.0, 0.0, 1.0);
}
"#;

/// NV12 → RGB for camera and capture-card frames (uploaded as a Y plane and an interleaved UV
/// plane, converted once into the source's normal texture, the way OBS does it).
const YUV_SHADER: &str = r#"
@group(0) @binding(0) var tex_y: texture_2d<f32>;
@group(0) @binding(1) var tex_uv: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct VOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VOut {
    let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
    var o: VOut;
    o.pos = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
    o.uv = vec2<f32>(p.x, 1.0 - p.y);
    return o;
}

// Limited-range (16-235 / 16-240) Y'CbCr, as cameras and capture cards send it.
fn ycc(uv: vec2<f32>) -> vec3<f32> {
    let y = (textureSample(tex_y, samp, uv).r - 16.0 / 255.0) * (255.0 / 219.0);
    let c = (textureSample(tex_uv, samp, uv).rg - vec2<f32>(128.0 / 255.0)) * (255.0 / 224.0);
    return vec3<f32>(y, c.x, c.y);
}

@fragment
fn fs_709(v: VOut) -> @location(0) vec4<f32> {
    let p = ycc(v.uv);
    let rgb = vec3<f32>(p.x + 1.5748 * p.z, p.x - 0.1873 * p.y - 0.4681 * p.z, p.x + 1.8556 * p.y);
    return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}

@fragment
fn fs_601(v: VOut) -> @location(0) vec4<f32> {
    let p = ycc(v.uv);
    let rgb = vec3<f32>(p.x + 1.402 * p.z, p.x - 0.344136 * p.y - 0.714136 * p.z, p.x + 1.772 * p.y);
    return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}
"#;

const CANVAS_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;
const Y_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::R8Unorm;
const UV_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rg8Unorm;
/// Most quads one frame can draw (items plus blits).
const MAX_QUADS: usize = 512;

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable, Default)]
struct Vertex {
    pos: [f32; 2],
    uv: [f32; 2],
    opaque: f32,
    alpha: f32,
    /// Rounded corners (see corner_mask): position from the box centre; half size + radius.
    local: [f32; 2],
    round: [f32; 3],
}

/// Pixel layout of data uploaded into a source texture.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PixelFormat {
    Rgba8,
    Bgra8,
    /// Y plane (width × height) then interleaved UV (width × height/2), like cameras send.
    Nv12,
}

impl PixelFormat {
    fn texture_format(self) -> wgpu::TextureFormat {
        match self {
            PixelFormat::Rgba8 => wgpu::TextureFormat::Rgba8Unorm,
            PixelFormat::Bgra8 => wgpu::TextureFormat::Bgra8Unorm,
            // Converted on the GPU into a normal RGBA texture.
            PixelFormat::Nv12 => wgpu::TextureFormat::Rgba8Unorm,
        }
    }
}

/// The planes an NV12 frame is uploaded into before conversion.
struct YuvPlanes {
    y: wgpu::Texture,
    uv: wgpu::Texture,
    bind_group: wgpu::BindGroup,
    /// HD and up use BT.709 colors; SD uses BT.601.
    bt709: bool,
}

/// A GPU texture owned by one source.
pub struct SourceTexture {
    texture: wgpu::Texture,
    bind_group: wgpu::BindGroup,
    pub width: u32,
    pub height: u32,
    format: PixelFormat,
    yuv: Option<YuvPlanes>,
}

/// One item to draw this frame, bottom to top.
/// One source recorded on its own: its id (stable while it records), texture and size.
pub struct IsoJob<'a> {
    pub id: &'a str,
    pub texture: &'a SourceTexture,
    pub width: u32,
    pub height: u32,
}

/// NV12 planes (double-buffered) for a source recorded on its own.
struct IsoPlanes {
    width: u32,
    height: u32,
    y: Target,
    uv: Target,
    /// Which buffer holds last frame's copy.
    pending: Option<bool>,
}

pub struct DrawItem<'a> {
    pub texture: &'a SourceTexture,
    /// The source's natural size in pixels (what crop and scale apply to).
    pub source_width: f32,
    pub source_height: f32,
    pub transform: Transform,
    pub opaque: bool,
    /// Colors already multiplied by alpha (how Chromium hands over web pages).
    pub premultiplied: bool,
    /// Opacity multiplier, 0..=1.
    pub alpha: f32,
    /// Effects to run on this item first (empty: drawn straight from its texture).
    pub effects: &'a [crate::effects::EffectDesc],
    /// The picture a mask effect uses.
    pub mask: Option<&'a SourceTexture>,
    /// Rounded corners, in canvas pixels (0 = square).
    pub radius: f32,
}

#[cfg_attr(not(test), allow(dead_code))]
impl<'a> DrawItem<'a> {
    /// A plain item: no effects, fully opaque.
    pub fn plain(texture: &'a SourceTexture, source_width: f32, source_height: f32, transform: Transform) -> Self {
        Self { texture, source_width, source_height, transform, opaque: true, premultiplied: false, alpha: 1.0, effects: &[], mask: None, radius: 0.0 }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    Left,
    Right,
    Up,
    Down,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransitionKind {
    Fade,
    /// Both scenes move: the old one out, the new one in.
    Slide(Direction),
    /// The new scene moves in over the old one.
    Swipe(Direction),
    /// A video plays on top; the scene switches underneath at its transition point.
    Stinger,
    /// Punch in on the old scene with a motion blur; the new one settles in from a zoom.
    Zoom,
    /// A circle opens from the middle with a glowing edge.
    Iris,
    /// Digital breakup: torn slices, colour split and a flash at the cut.
    Glitch,
}

impl TransitionKind {
    /// Drawn by the effects shader (both scenes at once) rather than as moving quads.
    fn effect(self) -> Option<u32> {
        match self {
            TransitionKind::Zoom => Some(0),
            TransitionKind::Iris => Some(1),
            TransitionKind::Glitch => Some(2),
            _ => None,
        }
    }
}

/// Transition effects that need both scenes per pixel.
const FX_SHADER: &str = r#"
@group(0) @binding(0) var from_tex: texture_2d<f32>;
@group(0) @binding(1) var to_tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
struct Fx { progress: f32, kind: u32, aspect: f32, pad: f32 };
@group(0) @binding(3) var<uniform> fx: Fx;

struct VOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VOut {
    let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
    var o: VOut;
    o.pos = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
    o.uv = vec2<f32>(p.x, 1.0 - p.y);
    return o;
}

fn hash(v: vec2<f32>) -> f32 {
    return fract(sin(dot(v, vec2<f32>(12.9898, 78.233))) * 43758.5453);
}

fn ease(t: f32) -> f32 { return t * t * (3.0 - 2.0 * t); }

// Zoom toward the centre with a short radial blur.
fn zoomed(t: texture_2d<f32>, uv: vec2<f32>, scale: f32, blur: f32) -> vec4<f32> {
    let c = vec2<f32>(0.5);
    var acc = vec4<f32>(0.0);
    for (var k = 0; k < 8; k = k + 1) {
        let s = scale * (1.0 + blur * f32(k) / 8.0);
        acc = acc + textureSampleLevel(t, samp, c + (uv - c) / s, 0.0);
    }
    return acc / 8.0;
}

@fragment
fn fs(v: VOut) -> @location(0) vec4<f32> {
    let p = clamp(fx.progress, 0.0, 1.0);
    let e = ease(p);
    if (fx.kind == 0u) {
        // Zoom: punch into the old scene, cross at the peak, settle out of a zoom on the new one.
        let peak = sin(p * 3.14159265);
        let a = zoomed(from_tex, v.uv, 1.0 + 1.5 * e, 0.25 * peak);
        let b = zoomed(to_tex, v.uv, 1.0 + 0.6 * (1.0 - e), 0.25 * peak);
        let mixv = smoothstep(0.35, 0.65, p);
        return vec4<f32>(mix(a.rgb, b.rgb, mixv) + vec3<f32>(0.25 * peak * peak), 1.0);
    }
    if (fx.kind == 1u) {
        // Iris: a circle grows from the centre (round on any canvas shape) with a glowing rim.
        let d = length((v.uv - vec2<f32>(0.5)) * vec2<f32>(fx.aspect, 1.0));
        let r = e * (0.5 * sqrt(fx.aspect * fx.aspect + 1.0) + 0.05);
        let edge = 0.012;
        let inside = 1.0 - smoothstep(r - edge, r + edge, d);
        let a = textureSampleLevel(from_tex, samp, v.uv, 0.0).rgb;
        let b = textureSampleLevel(to_tex, samp, v.uv, 0.0).rgb;
        let rim = exp(-pow((d - r) / 0.02, 2.0)) * sin(p * 3.14159265);
        return vec4<f32>(mix(a, b, inside) + vec3<f32>(0.55, 0.75, 1.0) * rim, 1.0);
    }
    // Glitch: torn slices, colour split, blocky swaps and a flash at the cut.
    let amp = sin(p * 3.14159265);
    let step_t = floor(p * 24.0);
    let row = floor(v.uv.y * 28.0);
    let tear = (hash(vec2<f32>(row, step_t)) - 0.5) * 0.18 * amp * step(0.45, hash(vec2<f32>(row * 3.1, step_t)));
    let uv = vec2<f32>(fract(v.uv.x + tear), v.uv.y);
    let block = hash(floor(v.uv * vec2<f32>(16.0, 9.0)) + step_t);
    let use_to = select(0.0, 1.0, block < e);
    let split = 0.012 * amp;
    let a = vec3<f32>(
        textureSampleLevel(from_tex, samp, uv + vec2<f32>(split, 0.0), 0.0).r,
        textureSampleLevel(from_tex, samp, uv, 0.0).g,
        textureSampleLevel(from_tex, samp, uv - vec2<f32>(split, 0.0), 0.0).b);
    let b = vec3<f32>(
        textureSampleLevel(to_tex, samp, uv + vec2<f32>(split, 0.0), 0.0).r,
        textureSampleLevel(to_tex, samp, uv, 0.0).g,
        textureSampleLevel(to_tex, samp, uv - vec2<f32>(split, 0.0), 0.0).b);
    let flash = exp(-pow((p - 0.5) / 0.05, 2.0)) * 0.6;
    let scan = 0.04 * amp * sin(v.uv.y * 900.0);
    return vec4<f32>(mix(a, b, use_to) + vec3<f32>(flash) - vec3<f32>(scan), 1.0);
}
"#;

/// A transition in progress: `items` (in `render`) is the scene being switched to.
pub struct TransitionDraw<'a> {
    pub from: Vec<DrawItem<'a>>,
    pub kind: TransitionKind,
    /// 0..=1 through the transition.
    pub progress: f32,
    /// Stinger only: true once past the stinger's transition point.
    pub show_to: bool,
    /// Stinger / scene transition: drawn on top (the stinger video, or the transition scene's items).
    pub overlay: Vec<DrawItem<'a>>,
}

struct Readback {
    buffer: wgpu::Buffer,
    padded_bytes_per_row: u32,
    bytes_per_pixel: u32,
    width: u32,
    height: u32,
}

impl Readback {
    fn new(device: &wgpu::Device, width: u32, height: u32, bytes_per_pixel: u32) -> Self {
        let unpadded = width * bytes_per_pixel;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded_bytes_per_row = unpadded.div_ceil(align) * align;
        let buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("readback"),
            size: u64::from(padded_bytes_per_row) * u64::from(height),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        Self { buffer, padded_bytes_per_row, bytes_per_pixel, width, height }
    }
}

struct Target {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    readback: Readback,
    /// A second readback buffer for targets read every frame: the GPU fills one while the
    /// CPU reads last frame's from the other, so the render thread never waits on the GPU.
    alt: Option<Readback>,
}

impl Target {
    fn new(device: &wgpu::Device, label: &str, width: u32, height: u32, format: wgpu::TextureFormat) -> Self {
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let bpp = match format {
            wgpu::TextureFormat::R8Unorm => 1,
            wgpu::TextureFormat::Rg8Unorm => 2,
            _ => 4,
        };
        let readback = Readback::new(device, width, height, bpp);
        Self { texture, view, readback, alt: None }
    }

    /// A target read back every frame, with two buffers (see `alt`).
    fn new_piped(device: &wgpu::Device, label: &str, width: u32, height: u32, format: wgpu::TextureFormat) -> Self {
        let mut t = Self::new(device, label, width, height, format);
        t.alt = Some(Readback::new(device, width, height, t.readback.bytes_per_pixel));
        t
    }

    /// The readback buffer for this frame (`flip`) or the last one (`!flip`).
    fn buffer(&self, flip: bool) -> &Readback {
        match (&self.alt, flip) {
            (Some(alt), true) => alt,
            _ => &self.readback,
        }
    }
}

pub struct Compositor {
    device: wgpu::Device,
    queue: wgpu::Queue,
    pub adapter_name: String,
    pub backend: String,
    layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    /// Keyed by (target format, fragment entry point).
    pipelines: HashMap<(wgpu::TextureFormat, &'static str), wgpu::RenderPipeline>,
    yuv_layout: wgpu::BindGroupLayout,
    /// NV12 → RGB: [BT.709, BT.601].
    yuv_pipelines: [wgpu::RenderPipeline; 2],
    fx_layout: wgpu::BindGroupLayout,
    fx_pipeline: wgpu::RenderPipeline,
    fx_uniform: wgpu::Buffer,
    /// Both scene targets + the uniform, made with the scene targets.
    fx_bind_group: Option<wgpu::BindGroup>,
    vertices: wgpu::Buffer,
    canvas: Target,
    canvas_bind_group: wgpu::BindGroup,
    preview: Option<Target>,
    /// Which readback buffer this frame fills, and what last frame filled (preview, NV12) and
    /// in which submission, for the pipelined readback.
    /// A copy waiting to be read next frame, and which of the two buffers it's in: (preview, NV12).
    /// The preview isn't asked for every frame (it runs at 30 fps), so each stream keeps its own.
    pending: (Option<bool>, Option<bool>),
    last_submit: Option<wgpu::SubmissionIndex>,
    /// Studio Mode: the scene being edited, drawn at preview size (never sent to outputs).
    studio: Option<Target>,
    /// NV12 planes for the encoders, made the first time an output asks for them.
    nv12: Option<(Target, Target)>,
    /// Offscreen copies of the outgoing and incoming scenes, made for the first transition.
    scenes: Option<[(Target, wgpu::BindGroup); 2]>,
    /// Editable recording: NV12 planes for sources recorded on their own, by size.
    iso: HashMap<String, IsoPlanes>,
    last_iso_submit: Option<wgpu::SubmissionIndex>,
    /// A full-frame quad for those (the main vertex buffer is rewritten every frame).
    iso_quad: wgpu::Buffer,
    /// Item effects, set up the first time an item has any.
    effects: Option<Effects>,
    /// Multiview: every scene small in one picture, made when Multiview is first shown.
    multiview: Option<Multiview>,
    started: std::time::Instant,
    pub canvas_width: u32,
    pub canvas_height: u32,
}

/// Multiview's grid picture and its own vertex buffer (the main one is rewritten every frame).
struct Multiview {
    target: Target,
    vertices: wgpu::Buffer,
    cols: u32,
    cell_width: u32,
    cell_height: u32,
    /// The copy waiting to be read: (buffer, number of scenes, submission).
    pending: Option<(bool, u32, wgpu::SubmissionIndex)>,
}

/// One multiview picture: scenes in a grid of `cols` columns, each cell `cell_width` x `cell_height`,
/// left to right, top to bottom, in the order they were given.
pub struct MultiviewFrame {
    pub width: u32,
    pub height: u32,
    pub cols: u32,
    pub cell_width: u32,
    pub cell_height: u32,
    pub count: u32,
    pub data: Vec<u8>,
}

/// Grid size for `n` scenes: up to 4 across.
pub fn multiview_grid(n: u32) -> (u32, u32) {
    let n = n.max(1);
    let cols = n.min(4);
    (cols, n.div_ceil(cols))
}

/// Everything one frame produced, when asked for.
pub struct FrameOutputs {
    pub preview: Option<(u32, u32, Vec<u8>)>,
    /// Studio Mode's edit scene, at preview size.
    pub studio: Option<(u32, u32, Vec<u8>)>,
    /// (Y plane width*height, interleaved UV plane width*height/2).
    pub nv12: Option<(Vec<u8>, Vec<u8>)>,
    pub canvas_rgba: Option<Vec<u8>>,
}

#[derive(Default, Clone, Copy)]
pub struct FrameRequest {
    pub preview: bool,
    pub nv12: bool,
    pub canvas_rgba: bool,
}

impl Compositor {
    pub fn new(canvas_width: u32, canvas_height: u32, preview_width: u32) -> Result<Self, String> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: wgpu::Backends::PRIMARY,
            ..wgpu::InstanceDescriptor::new_without_display_handle()
        });
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: None,
            ..Default::default()
        }))
        .map_err(|e| format!("No usable GPU found: {e}"))?;
        let info = adapter.get_info();

        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("engine"),
            ..Default::default()
        }))
        .map_err(|e| format!("Couldn't open the GPU: {e}"))?;
        Ok(Self::build(device, queue, info.name, format!("{:?}", info.backend), None, canvas_width, canvas_height, preview_width))
    }

    /// A second canvas (the vertical one) on the same GPU: it draws the same sources' textures.
    pub fn sibling(&self, canvas_width: u32, canvas_height: u32, preview_width: u32) -> Self {
        Self::build(
            self.device.clone(),
            self.queue.clone(),
            self.adapter_name.clone(),
            self.backend.clone(),
            Some((self.layout.clone(), self.sampler.clone())),
            canvas_width,
            canvas_height,
            preview_width,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build(
        device: wgpu::Device,
        queue: wgpu::Queue,
        adapter_name: String,
        backend: String,
        shared: Option<(wgpu::BindGroupLayout, wgpu::Sampler)>,
        canvas_width: u32,
        canvas_height: u32,
        preview_width: u32,
    ) -> Self {
        let (shared_layout, shared_sampler) = shared.unzip();
        let layout = shared_layout.unwrap_or_else(|| device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("texture"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        }));

        let sampler = shared_sampler.unwrap_or_else(|| device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("linear"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        }));

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("quad"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("quad"),
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });

        let mut pipelines = HashMap::new();
        for (format, entry) in [(CANVAS_FORMAT, "fs"), (Y_FORMAT, "fs_y"), (UV_FORMAT, "fs_uv")] {
            let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("quad"),
                layout: Some(&pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs"),
                    compilation_options: Default::default(),
                    buffers: &[Some(wgpu::VertexBufferLayout {
                        array_stride: std::mem::size_of::<Vertex>() as u64,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &wgpu::vertex_attr_array![0 => Float32x2, 1 => Float32x2, 2 => Float32, 3 => Float32, 4 => Float32x2, 5 => Float32x3],
                    })],
                },
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some(entry),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format,
                        blend: if entry == "fs" { Some(wgpu::BlendState::ALPHA_BLENDING) } else { None },
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            });
            pipelines.insert((format, entry), pipeline);
        }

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
        let yuv_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("yuv"),
            entries: &[
                tex_entry(0),
                tex_entry(1),
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let yuv_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("yuv"),
            source: wgpu::ShaderSource::Wgsl(YUV_SHADER.into()),
        });
        let yuv_pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("yuv"),
            bind_group_layouts: &[Some(&yuv_layout)],
            immediate_size: 0,
        });
        let yuv_pipeline = |entry: &str| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("yuv"),
                layout: Some(&yuv_pipeline_layout),
                vertex: wgpu::VertexState { module: &yuv_shader, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &yuv_shader,
                    entry_point: Some(entry),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: PixelFormat::Nv12.texture_format(),
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            })
        };
        let yuv_pipelines = [yuv_pipeline("fs_709"), yuv_pipeline("fs_601")];

        let fx_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("fx"),
            entries: &[
                tex_entry(0),
                tex_entry(1),
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None },
                    count: None,
                },
            ],
        });
        let fx_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("fx"), source: wgpu::ShaderSource::Wgsl(FX_SHADER.into()) });
        let fx_pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("fx"),
            bind_group_layouts: &[Some(&fx_layout)],
            immediate_size: 0,
        });
        let fx_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("fx"),
            layout: Some(&fx_pipeline_layout),
            vertex: wgpu::VertexState { module: &fx_shader, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &fx_shader,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState { format: CANVAS_FORMAT, blend: None, write_mask: wgpu::ColorWrites::ALL })],
            }),
            multiview_mask: None,
            cache: None,
        });
        let fx_uniform = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("fx"),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let vertices = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("quads"),
            size: (MAX_QUADS * 6 * std::mem::size_of::<Vertex>()) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let canvas = Target::new(&device, "canvas", canvas_width, canvas_height, CANVAS_FORMAT);
        let canvas_view = canvas.texture.create_view(&wgpu::TextureViewDescriptor::default());
        let canvas_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("canvas"),
            layout: &layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&canvas_view) },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&sampler) },
            ],
        });
        let iso_quad = {
            use wgpu::util::DeviceExt;
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("iso-quad"),
                contents: bytemuck::cast_slice(&Self::blit_quad()),
                usage: wgpu::BufferUsages::VERTEX,
            })
        };

        let mut compositor = Self {
            device,
            queue,
            adapter_name,
            backend,
            layout,
            sampler,
            pipelines,
            yuv_layout,
            yuv_pipelines,
            fx_layout,
            fx_pipeline,
            fx_uniform,
            fx_bind_group: None,
            vertices,
            canvas,
            canvas_bind_group,
            preview: None,
            pending: (None, None),
            last_submit: None,
            studio: None,
            nv12: None,
            scenes: None,
            iso: HashMap::new(),
            last_iso_submit: None,
            iso_quad,
            effects: None,
            multiview: None,
            started: std::time::Instant::now(),
            canvas_width,
            canvas_height,
        };
        compositor.set_preview_width(preview_width);
        // Made now rather than on the first scene change, so the first transition doesn't hitch.
        compositor.ensure_scene_targets();
        compositor
    }

    pub fn set_preview_width(&mut self, preview_width: u32) {
        let (w, h) = crate::preview::preview_size(self.canvas_width, self.canvas_height, preview_width);
        self.preview = Some(Target::new_piped(&self.device, "preview", w, h, CANVAS_FORMAT));
        self.pending.0 = None;
        self.studio = None; // remade at the new size when Studio Mode next draws
    }

    /// Create a texture for a source, or reuse `existing` if it still fits.
    pub fn ensure_texture(
        &self,
        existing: Option<SourceTexture>,
        width: u32,
        height: u32,
        format: PixelFormat,
    ) -> SourceTexture {
        if let Some(t) = existing {
            if t.width == width && t.height == height && t.format == format {
                return t;
            }
        }
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("source"),
            size: wgpu::Extent3d { width: width.max(1), height: height.max(1), depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: format.texture_format(),
            usage: if format == PixelFormat::Nv12 {
                wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT
            } else {
                wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST
            },
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let yuv = (format == PixelFormat::Nv12).then(|| {
            let plane = |label, w: u32, h: u32, format| {
                self.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some(label),
                    size: wgpu::Extent3d { width: w.max(1), height: h.max(1), depth_or_array_layers: 1 },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                    view_formats: &[],
                })
            };
            let y = plane("camera y", width, height, wgpu::TextureFormat::R8Unorm);
            let uv = plane("camera uv", width / 2, height / 2, wgpu::TextureFormat::Rg8Unorm);
            let (yv, uvv) = (y.create_view(&Default::default()), uv.create_view(&Default::default()));
            let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("yuv"),
                layout: &self.yuv_layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&yv) },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&uvv) },
                    wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                ],
            });
            YuvPlanes { y, uv, bind_group, bt709: height >= 720 }
        });
        let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("source"),
            layout: &self.layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.sampler) },
            ],
        });
        SourceTexture { texture, bind_group, width: width.max(1), height: height.max(1), format, yuv }
    }

    /// Upload an NV12 frame (Y plane, then interleaved UV) and convert it into the source's
    /// texture on the GPU.
    fn upload_nv12(&self, texture: &SourceTexture, yuv: &YuvPlanes, data: &[u8]) {
        let (w, h) = (texture.width, texture.height);
        let (cw, ch) = (w / 2, h / 2);
        let y_len = (w * h) as usize;
        let uv_len = (cw * 2 * ch) as usize;
        if data.len() < y_len + uv_len || cw == 0 || ch == 0 {
            return;
        }
        let write = |tex: &wgpu::Texture, bytes: &[u8], bpr: u32, tw: u32, th: u32| {
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo { texture: tex, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                bytes,
                wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(bpr), rows_per_image: Some(th) },
                wgpu::Extent3d { width: tw, height: th, depth_or_array_layers: 1 },
            );
        };
        write(&yuv.y, &data[..y_len], w, w, h);
        write(&yuv.uv, &data[y_len..y_len + uv_len], cw * 2, cw, ch);

        let view = texture.texture.create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("yuv") });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("yuv"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&self.yuv_pipelines[if yuv.bt709 { 0 } else { 1 }]);
            pass.set_bind_group(0, &yuv.bind_group, &[]);
            pass.draw(0..3, 0..1);
        }
        self.queue.submit([encoder.finish()]);
    }

    /// Upload tightly packed pixels (width * 4 bytes per row) into a source texture.
    pub fn upload(&self, texture: &SourceTexture, pixels: &[u8]) {
        if let Some(yuv) = &texture.yuv {
            self.upload_nv12(texture, yuv, pixels);
            return;
        }
        let expected = (texture.width * texture.height * 4) as usize;
        if pixels.len() < expected {
            return;
        }
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &pixels[..expected],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(texture.width * 4),
                rows_per_image: Some(texture.height),
            },
            wgpu::Extent3d { width: texture.width, height: texture.height, depth_or_array_layers: 1 },
        );
    }

    fn to_clip(&self, x: f32, y: f32) -> [f32; 2] {
        [x / self.canvas_width as f32 * 2.0 - 1.0, 1.0 - y / self.canvas_height as f32 * 2.0]
    }

    fn item_quad(&self, item: &DrawItem<'_>) -> [Vertex; 6] {
        let t = item.transform;
        let (sw, sh) = (item.source_width.max(1.0), item.source_height.max(1.0));
        let crop_w = (sw - t.crop_left - t.crop_right).max(0.0);
        let crop_h = (sh - t.crop_top - t.crop_bottom).max(0.0);
        let w = crop_w * t.scale_x;
        let h = crop_h * t.scale_y;
        let (cx, cy) = (t.x + w / 2.0, t.y + h / 2.0);
        let (sin, cos) = t.rotation.to_radians().sin_cos();
        let corner = |lx: f32, ly: f32| self.to_clip(cx + lx * cos - ly * sin, cy + lx * sin + ly * cos);

        let u0 = t.crop_left / sw;
        let u1 = (sw - t.crop_right) / sw;
        let v0 = t.crop_top / sh;
        let v1 = (sh - t.crop_bottom) / sh;
        let opaque = if item.opaque {
            1.0
        } else if item.premultiplied {
            2.0
        } else {
            0.0
        };
        let alpha = item.alpha.clamp(0.0, 1.0);
        let (hw, hh) = (w.abs() / 2.0, h.abs() / 2.0);
        let round = [hw, hh, item.radius.clamp(0.0, hw.min(hh))];
        let v = |lx: f32, ly: f32, uv: [f32; 2]| Vertex { pos: corner(lx, ly), uv, opaque, alpha, local: [lx, ly], round };
        let tl = v(-w / 2.0, -h / 2.0, [u0, v0]);
        let tr = v(w / 2.0, -h / 2.0, [u1, v0]);
        let bl = v(-w / 2.0, h / 2.0, [u0, v1]);
        let br = v(w / 2.0, h / 2.0, [u1, v1]);
        [tl, bl, tr, tr, bl, br]
    }

    fn blit_quad() -> [Vertex; 6] {
        let (v_top, v_bottom) = (0.0, 1.0);
        let tl = Vertex { pos: [-1.0, 1.0], uv: [0.0, v_top], opaque: 1.0, alpha: 1.0, ..Default::default() };
        let tr = Vertex { pos: [1.0, 1.0], uv: [1.0, v_top], opaque: 1.0, alpha: 1.0, ..Default::default() };
        let bl = Vertex { pos: [-1.0, -1.0], uv: [0.0, v_bottom], opaque: 1.0, alpha: 1.0, ..Default::default() };
        let br = Vertex { pos: [1.0, -1.0], uv: [1.0, v_bottom], opaque: 1.0, alpha: 1.0, ..Default::default() };
        [tl, bl, tr, tr, bl, br]
    }

    /// A whole-scene quad, offset by (dx, dy) canvas pixels.
    fn scene_quad(&self, dx: f32, dy: f32, alpha: f32) -> [Vertex; 6] {
        let (w, h) = (self.canvas_width as f32, self.canvas_height as f32);
        let p = |x: f32, y: f32| self.to_clip(x + dx, y + dy);
        let v = |pos, uv| Vertex { pos, uv, opaque: 1.0, alpha, ..Default::default() };
        let (tl, tr, bl, br) = (v(p(0.0, 0.0), [0.0, 0.0]), v(p(w, 0.0), [1.0, 0.0]), v(p(0.0, h), [0.0, 1.0]), v(p(w, h), [1.0, 1.0]));
        [tl, bl, tr, tr, bl, br]
    }

    /// (from, to) scene quads for a transition at `progress`.
    fn transition_quads(&self, t: &TransitionDraw<'_>) -> Vec<(usize, [Vertex; 6])> {
        let p = t.progress.clamp(0.0, 1.0);
        let e = p * p * (3.0 - 2.0 * p); // smoothstep easing
        let (w, h) = (self.canvas_width as f32, self.canvas_height as f32);
        let dir = |d: Direction, amount: f32| match d {
            Direction::Left => (-w * amount, 0.0),
            Direction::Right => (w * amount, 0.0),
            Direction::Up => (0.0, -h * amount),
            Direction::Down => (0.0, h * amount),
        };
        match t.kind {
            TransitionKind::Fade => vec![(0, self.scene_quad(0.0, 0.0, 1.0)), (1, self.scene_quad(0.0, 0.0, e))],
            TransitionKind::Slide(d) => {
                let (ox, oy) = dir(d, e);
                let (ix, iy) = dir(d, e - 1.0);
                vec![(0, self.scene_quad(ox, oy, 1.0)), (1, self.scene_quad(ix, iy, 1.0))]
            }
            TransitionKind::Swipe(d) => {
                let (ix, iy) = dir(d, e - 1.0);
                vec![(0, self.scene_quad(0.0, 0.0, 1.0)), (1, self.scene_quad(ix, iy, 1.0))]
            }
            TransitionKind::Stinger => vec![(if t.show_to { 1 } else { 0 }, self.scene_quad(0.0, 0.0, 1.0))],
            // Drawn by the effects shader.
            TransitionKind::Zoom | TransitionKind::Iris | TransitionKind::Glitch => Vec::new(),
        }
    }

    fn ensure_scene_targets(&mut self) {
        if self.scenes.is_some() {
            return;
        }
        let make = |label| {
            let t = Target::new(&self.device, label, self.canvas_width, self.canvas_height, CANVAS_FORMAT);
            let view = t.texture.create_view(&wgpu::TextureViewDescriptor::default());
            let bg = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some(label),
                layout: &self.layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                ],
            });
            (t, bg)
        };
        let scenes = [make("scene-from"), make("scene-to")];
        let (from_view, to_view) = (scenes[0].0.texture.create_view(&Default::default()), scenes[1].0.texture.create_view(&Default::default()));
        self.fx_bind_group = Some(self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("fx"),
            layout: &self.fx_layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&from_view) },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&to_view) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                wgpu::BindGroupEntry { binding: 3, resource: self.fx_uniform.as_entire_binding() },
            ],
        }));
        self.scenes = Some(scenes);
    }

    /// Run every item's effects (live scene, outgoing scene, Studio Mode scene) in one submission
    /// ahead of the frame. Returns, per list, each item's result (empty list: none had effects).
    fn run_effects(&mut self, lists: [&[DrawItem<'_>]; 4]) -> [Vec<Option<FxResult>>; 4] {
        let any = lists.iter().any(|l| l.iter().any(|i| !i.effects.is_empty()));
        if !any {
            if let Some(fx) = &mut self.effects {
                fx.begin_frame();
            }
            return Default::default();
        }
        let fx = self.effects.get_or_insert_with(|| Effects::new(&self.device, &self.queue, &self.layout, &self.sampler));
        fx.begin_frame();
        let mut jobs = Vec::new();
        let mut owner = Vec::new();
        for (l, list) in lists.iter().enumerate() {
            for (i, item) in list.iter().enumerate() {
                if item.effects.is_empty() {
                    continue;
                }
                jobs.push(FxJob {
                    source: &item.texture.texture,
                    source_width: item.source_width,
                    source_height: item.source_height,
                    transform: &item.transform,
                    alpha_mode: if item.opaque { 1.0 } else if item.premultiplied { 2.0 } else { 0.0 },
                    effects: item.effects,
                    mask: item.mask.map(|m| &m.texture),
                    radius: item.radius,
                });
                owner.push((l, i));
            }
        }
        // Wrapped so animated effects keep float precision on long streams.
        let time = self.started.elapsed().as_secs_f32() % 3600.0;
        let results = fx.run(&jobs, time);
        let mut out: [Vec<Option<FxResult>>; 4] = Default::default();
        for (l, list) in lists.iter().enumerate() {
            out[l] = (0..list.len()).map(|_| None).collect();
        }
        for ((l, i), r) in owner.into_iter().zip(results) {
            out[l][i] = r;
        }
        out
    }

    /// Where an item's effect result goes: same centre, rotation and flip as the item, grown by the
    /// padding the effects added.
    fn fx_item<'a>(item: &DrawItem<'a>, r: &FxResult) -> DrawItem<'a> {
        let t = &item.transform;
        let crop_w = (item.source_width.max(1.0) - t.crop_left - t.crop_right).max(0.0);
        let crop_h = (item.source_height.max(1.0) - t.crop_top - t.crop_bottom).max(0.0);
        let (cx, cy) = (t.x + crop_w * t.scale_x / 2.0, t.y + crop_h * t.scale_y / 2.0);
        let sx = r.scale * if t.scale_x < 0.0 { -1.0 } else { 1.0 };
        let sy = r.scale * if t.scale_y < 0.0 { -1.0 } else { 1.0 };
        let transform = Transform {
            x: cx - r.width * sx / 2.0,
            y: cy - r.height * sy / 2.0,
            scale_x: sx,
            scale_y: sy,
            rotation: t.rotation,
            crop_left: 0.0,
            crop_top: 0.0,
            crop_right: 0.0,
            crop_bottom: 0.0,
        };
        DrawItem { source_width: r.width, source_height: r.height, transform, opaque: false, premultiplied: false, effects: &[], mask: None, radius: 0.0, ..*item }
    }

    fn quad_for(&self, item: &DrawItem<'_>, fx: Option<&FxResult>) -> [Vertex; 6] {
        match fx {
            Some(r) => self.item_quad(&Self::fx_item(item, r)),
            None => self.item_quad(item),
        }
    }

    /// Render one frame and read back whatever `request` asks for.
    pub fn render(
        &mut self,
        items: &[DrawItem<'_>],
        transition: Option<&TransitionDraw<'_>>,
        studio: Option<&[DrawItem<'_>]>,
        request: FrameRequest,
    ) -> FrameOutputs {
        if transition.is_some() {
            self.ensure_scene_targets();
        }
        if studio.is_some() && self.studio.is_none() {
            if let Some(p) = &self.preview {
                let (w, h) = (p.readback.width, p.readback.height);
                self.studio = Some(Target::new(&self.device, "studio", w, h, CANVAS_FORMAT));
            }
        }
        let studio = studio.filter(|_| request.preview);
        let [fx_items, fx_from, fx_studio, fx_overlay] =
            self.run_effects([items, transition.map_or(&[][..], |t| &t.from[..]), studio.unwrap_or(&[]), transition.map_or(&[][..], |t| &t.overlay[..])]);
        // Vertex data: the live scene's items, the outgoing scene's items (during a transition),
        // the transition quads + stinger, then one full-screen quad shared by every blit.
        let budget = MAX_QUADS - 8;
        let budget = if studio.is_some() { budget * 2 / 3 } else { budget };
        // Scene-as-transition draws a third scene on top: everyone gets a bit less room.
        let has_overlay = transition.is_some_and(|t| !t.overlay.is_empty());
        let (scene_budget, overlay_budget) = if has_overlay { (budget * 3 / 8, budget / 4) } else { (budget / 2, 0) };
        let mut verts: Vec<Vertex> = Vec::with_capacity((items.len() + 8) * 6);
        for (i, item) in items.iter().take(scene_budget).enumerate() {
            verts.extend_from_slice(&self.quad_for(item, fx_items.get(i).and_then(|r| r.as_ref())));
        }
        let item_count = verts.len() as u32 / 6;
        let from_first = item_count;
        let mut from_count = 0u32;
        let mut trans_quads: Vec<(usize, u32)> = Vec::new(); // (scene index, first vertex)
        let mut overlay_first = None;
        if let Some(t) = transition {
            for (i, item) in t.from.iter().take(scene_budget).enumerate() {
                verts.extend_from_slice(&self.quad_for(item, fx_from.get(i).and_then(|r| r.as_ref())));
                from_count += 1;
            }
            for (scene, quad) in self.transition_quads(t) {
                trans_quads.push((scene, verts.len() as u32));
                verts.extend_from_slice(&quad);
            }
            if !t.overlay.is_empty() {
                overlay_first = Some(verts.len() as u32);
                for (i, o) in t.overlay.iter().take(overlay_budget).enumerate() {
                    verts.extend_from_slice(&self.quad_for(o, fx_overlay.get(i).and_then(|r| r.as_ref())));
                }
            }
        }
        let studio_first = verts.len() as u32 / 6; // in quads, like the item lists
        let mut studio_count = 0u32;
        if let Some(list) = studio {
            for (i, item) in list.iter().take(MAX_QUADS / 3 - 4).enumerate() {
                verts.extend_from_slice(&self.quad_for(item, fx_studio.get(i).and_then(|r| r.as_ref())));
                studio_count += 1;
            }
        }
        let blit_first = verts.len() as u32;
        verts.extend_from_slice(&Self::blit_quad());
        self.queue.write_buffer(&self.vertices, 0, bytemuck::cast_slice(&verts));

        if request.nv12 && self.nv12.is_none() {
            let (w, h) = (self.canvas_width, self.canvas_height);
            self.nv12 = Some((
                Target::new_piped(&self.device, "nv12-y", w, h, Y_FORMAT),
                Target::new_piped(&self.device, "nv12-uv", w / 2, h / 2, UV_FORMAT),
            ));
            self.pending.1 = None;
        }

        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("frame") });

        // 1) Scene(s) -> canvas. Normally the live scene is drawn straight onto the canvas; during
        //    a transition both scenes go to offscreen textures first, then get combined.
        let pipeline = &self.pipelines[&(CANVAS_FORMAT, "fs")];
        let pool = self.effects.as_ref().map(|e| &e.pool[..]).unwrap_or(&[]);
        let draw_items = |encoder: &mut wgpu::CommandEncoder, view: &wgpu::TextureView, list: &[DrawItem<'_>], fx: &[Option<FxResult>], first: u32, count: u32| {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("scene"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            });
            pass.set_pipeline(pipeline);
            pass.set_vertex_buffer(0, self.vertices.slice(..));
            for (i, item) in list.iter().take(count as usize).enumerate() {
                let bind_group = match fx.get(i).and_then(|r| r.as_ref()) {
                    Some(r) => &pool[r.tex].bind_group,
                    None => &item.texture.bind_group,
                };
                pass.set_bind_group(0, bind_group, &[]);
                let v = (first + i as u32) * 6;
                pass.draw(v..v + 6, 0..1);
            }
        };
        match (transition, &self.scenes) {
            (Some(t), Some([(from_t, from_bg), (to_t, to_bg)])) => {
                draw_items(&mut encoder, &from_t.view, &t.from, &fx_from, from_first, from_count);
                draw_items(&mut encoder, &to_t.view, items, &fx_items, 0, item_count);
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("transition"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &self.canvas.view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                    })],
                    ..Default::default()
                });
                if let (Some(kind), Some(bg)) = (t.kind.effect(), &self.fx_bind_group) {
                    let data: [u32; 4] = [
                        t.progress.clamp(0.0, 1.0).to_bits(),
                        kind,
                        (self.canvas_width as f32 / self.canvas_height.max(1) as f32).to_bits(),
                        0,
                    ];
                    self.queue.write_buffer(&self.fx_uniform, 0, bytemuck::cast_slice(&data));
                    pass.set_pipeline(&self.fx_pipeline);
                    pass.set_bind_group(0, bg, &[]);
                    pass.draw(0..3, 0..1);
                }
                pass.set_pipeline(pipeline);
                pass.set_vertex_buffer(0, self.vertices.slice(..));
                for (scene, first) in &trans_quads {
                    pass.set_bind_group(0, if *scene == 0 { from_bg } else { to_bg }, &[]);
                    pass.draw(*first..*first + 6, 0..1);
                }
                if let Some(first) = overlay_first {
                    for (i, o) in t.overlay.iter().take(overlay_budget).enumerate() {
                        let bind_group = match fx_overlay.get(i).and_then(|r| r.as_ref()) {
                            Some(r) => &pool[r.tex].bind_group,
                            None => &o.texture.bind_group,
                        };
                        let v = first + i as u32 * 6;
                        pass.set_bind_group(0, bind_group, &[]);
                        pass.draw(v..v + 6, 0..1);
                    }
                }
            }
            _ => draw_items(&mut encoder, &self.canvas.view, items, &fx_items, 0, item_count),
        }
        // Item quads are in canvas coordinates mapped to clip space, so the edit scene draws
        // straight into the smaller studio target.
        if let (Some(list), Some(target)) = (studio, &self.studio) {
            draw_items(&mut encoder, &target.view, list, &fx_studio, studio_first, studio_count);
        }

        // 2) Canvas -> preview / NV12 planes.
        let nv12 = self.nv12.as_ref();
        let blits = [
            (request.preview, self.preview.as_ref(), (CANVAS_FORMAT, "fs")),
            (request.nv12, nv12.map(|p| &p.0), (Y_FORMAT, "fs_y")),
            (request.nv12, nv12.map(|p| &p.1), (UV_FORMAT, "fs_uv")),
        ];
        for (wanted, target, key) in blits {
            let (true, Some(target)) = (wanted, target) else { continue };
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("blit"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target.view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            });
            pass.set_pipeline(&self.pipelines[&key]);
            pass.set_vertex_buffer(0, self.vertices.slice(..));
            pass.set_bind_group(0, &self.canvas_bind_group, &[]);
            pass.draw(blit_first..blit_first + 6, 0..1);
        }

        // 3) Copy the targets we need into mappable buffers. Preview and NV12 alternate between
        //    two buffers (this frame's copy goes in one, last frame's is read from the other).
        // Each copy goes in whichever buffer isn't still holding last frame's.
        let (was_preview, was_nv12) = self.pending;
        let preview_slot = was_preview.map_or(false, |b| !b);
        let nv12_slot = was_nv12.map_or(false, |b| !b);
        let copies = [
            (request.preview, self.preview.as_ref().map(|t| (t, t.buffer(preview_slot)))),
            (request.nv12, nv12.map(|p| (&p.0, p.0.buffer(nv12_slot)))),
            (request.nv12, nv12.map(|p| (&p.1, p.1.buffer(nv12_slot)))),
            (request.canvas_rgba, Some((&self.canvas, &self.canvas.readback))),
            (studio.is_some(), self.studio.as_ref().map(|t| (t, &t.readback))),
        ];
        for (wanted, target) in copies {
            let (true, Some((target, readback))) = (wanted, target) else { continue };
            encoder.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture: &target.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &readback.buffer,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(readback.padded_bytes_per_row),
                        rows_per_image: Some(readback.height),
                    },
                },
                wgpu::Extent3d { width: readback.width, height: readback.height, depth_or_array_layers: 1 },
            );
        }

        let submitted = self.queue.submit(Some(encoder.finish()));
        let previous = self.last_submit.replace(submitted);

        let mut out = FrameOutputs { preview: None, studio: None, nv12: None, canvas_rgba: None };
        // Last frame's preview and NV12: that submission is (almost always) finished already, so
        // these reads don't wait on the frame just submitted.
        if let Some(slot) = was_preview {
            if let Some(t) = &self.preview {
                let rb = t.buffer(slot);
                out.preview = Some((rb.width, rb.height, self.read_after(rb, previous.clone())));
            }
        }
        // NV12 is asked for every frame while recording/streaming; one left over from before that
        // stopped is stale, so it's dropped.
        if let (Some(slot), true) = (was_nv12, request.nv12) {
            if let Some((y, uv)) = &self.nv12 {
                out.nv12 = Some((self.read_after(y.buffer(slot), previous.clone()), self.read_after(uv.buffer(slot), previous.clone())));
            }
        }
        self.pending = (
            (request.preview && self.preview.is_some()).then_some(preview_slot),
            (request.nv12 && self.nv12.is_some()).then_some(nv12_slot),
        );
        if studio.is_some() {
            if let Some(t) = &self.studio {
                out.studio = Some((t.readback.width, t.readback.height, self.read(&t.readback)));
            }
        }
        if request.canvas_rgba {
            out.canvas_rgba = Some(self.read(&self.canvas.readback));
        }
        out
    }

    /// Multiview: draw every scene into its cell of one grid picture. Read back pipelined like the
    /// preview: returns the picture drawn on the previous call (None the first time, or after the
    /// grid changed shape). Cheap enough to run a few times a second next to the main render.
    pub fn multiview(&mut self, scenes: &[Vec<DrawItem<'_>>], cell_width: u32) -> Option<MultiviewFrame> {
        if scenes.is_empty() {
            self.multiview = None;
            return None;
        }
        let (cell_w, cell_h) = crate::preview::preview_size(self.canvas_width, self.canvas_height, cell_width.clamp(32, 960));
        let (cols, rows) = multiview_grid(scenes.len() as u32);
        let (w, h) = (cols * cell_w, rows * cell_h);
        let fits = self.multiview.as_ref().is_some_and(|m| m.target.readback.width == w && m.target.readback.height == h && m.cols == cols && m.cell_width == cell_w);
        if !fits {
            let vertices = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("multiview quads"),
                size: (MAX_QUADS * 6 * std::mem::size_of::<Vertex>()) as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.multiview = Some(Multiview { target: Target::new_piped(&self.device, "multiview", w, h, CANVAS_FORMAT), vertices, cols, cell_width: cell_w, cell_height: cell_h, pending: None });
        }

        // Effects for every scene at once (they run in their own submission first).
        let flat: Vec<DrawItem<'_>> = scenes.iter().flat_map(|l| l.iter().map(|i| DrawItem { ..*i })).collect();
        let [fx, _, _, _] = self.run_effects([&flat, &[], &[], &[]]);
        let mut verts: Vec<Vertex> = Vec::with_capacity(flat.len() * 6);
        let mut ranges: Vec<(u32, u32)> = Vec::with_capacity(scenes.len()); // (first item index in flat, count)
        let mut at = 0usize;
        for list in scenes {
            let first = verts.len() / 6;
            let mut n = 0u32;
            for (i, item) in list.iter().enumerate() {
                if verts.len() / 6 >= MAX_QUADS {
                    break;
                }
                verts.extend_from_slice(&self.quad_for(item, fx.get(at + i).and_then(|r| r.as_ref())));
                n += 1;
            }
            ranges.push((first as u32, n));
            at += list.len();
        }
        let pool = self.effects.as_ref().map(|e| &e.pool[..]).unwrap_or(&[]);
        let mv = self.multiview.as_mut()?;
        self.queue.write_buffer(&mv.vertices, 0, bytemuck::cast_slice(&verts));

        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("multiview") });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("multiview"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &mv.target.view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            });
            pass.set_pipeline(&self.pipelines[&(CANVAS_FORMAT, "fs")]);
            pass.set_vertex_buffer(0, mv.vertices.slice(..));
            let mut item_at = 0usize;
            for (s, ((first, count), list)) in ranges.iter().zip(scenes).enumerate() {
                let (cx, cy) = ((s as u32 % cols) * cell_w, (s as u32 / cols) * cell_h);
                // Item quads are in canvas coordinates mapped to clip space; the viewport puts the
                // whole canvas into this cell (and clips anything outside it).
                pass.set_viewport(cx as f32, cy as f32, cell_w as f32, cell_h as f32, 0.0, 1.0);
                pass.set_scissor_rect(cx, cy, cell_w, cell_h);
                for i in 0..*count as usize {
                    let item = &list[i];
                    let bind_group = match fx.get(item_at + i).and_then(|r| r.as_ref()) {
                        Some(r) => &pool[r.tex].bind_group,
                        None => &item.texture.bind_group,
                    };
                    pass.set_bind_group(0, bind_group, &[]);
                    let v = (first + i as u32) * 6;
                    pass.draw(v..v + 6, 0..1);
                }
                item_at += list.len();
            }
        }
        let slot = mv.pending.as_ref().map_or(false, |(b, _, _)| !b);
        let readback = mv.target.buffer(slot);
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo { texture: &mv.target.texture, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            wgpu::TexelCopyBufferInfo {
                buffer: &readback.buffer,
                layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(readback.padded_bytes_per_row), rows_per_image: Some(readback.height) },
            },
            wgpu::Extent3d { width: readback.width, height: readback.height, depth_or_array_layers: 1 },
        );
        let submitted = self.queue.submit(Some(encoder.finish()));
        let previous = mv.pending.replace((slot, scenes.len() as u32, submitted));
        let (prev_slot, count, sub) = previous?;
        let mv = self.multiview.as_ref()?;
        let rb = mv.target.buffer(prev_slot);
        let data = self.read_after(rb, Some(sub));
        Some(MultiviewFrame { width: rb.width, height: rb.height, cols: mv.cols, cell_width: mv.cell_width, cell_height: mv.cell_height, count, data })
    }

    /// Multiview is off: let its picture go.
    pub fn drop_multiview(&mut self) {
        self.multiview = None;
    }

    /// Editable recording: every source recorded on its own, each scaled to its size, as NV12
    /// planes for its encoder. All are drawn in one submission and read back a frame later (like
    /// the main video), so recording several sources never makes the render thread wait on the
    /// GPU. Returns last frame's planes per job (None on a job's first frame).
    pub fn sources_nv12(&mut self, jobs: &[IsoJob<'_>]) -> Vec<Option<(Vec<u8>, Vec<u8>)>> {
        self.iso.retain(|id, p| jobs.iter().any(|j| j.id == id && j.width == p.width && j.height == p.height));
        if jobs.is_empty() {
            self.last_iso_submit = None;
            return Vec::new();
        }
        for j in jobs {
            if !self.iso.contains_key(j.id) {
                let planes = IsoPlanes {
                    width: j.width,
                    height: j.height,
                    y: Target::new_piped(&self.device, "iso-y", j.width, j.height, Y_FORMAT),
                    uv: Target::new_piped(&self.device, "iso-uv", j.width / 2, j.height / 2, UV_FORMAT),
                    pending: None,
                };
                self.iso.insert(j.id.to_string(), planes);
            }
        }
        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("iso") });
        let mut slots = Vec::with_capacity(jobs.len());
        for j in jobs {
            let planes = &self.iso[j.id];
            let slot = planes.pending.map_or(false, |b| !b);
            slots.push(slot);
            for (target, shader) in [(&planes.y, (Y_FORMAT, "fs_y")), (&planes.uv, (UV_FORMAT, "fs_uv"))] {
                {
                    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                        label: Some("iso"),
                        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                            view: &target.view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                        })],
                        ..Default::default()
                    });
                    pass.set_pipeline(&self.pipelines[&shader]);
                    pass.set_vertex_buffer(0, self.iso_quad.slice(..));
                    pass.set_bind_group(0, &j.texture.bind_group, &[]);
                    pass.draw(0..6, 0..1);
                }
                let readback = target.buffer(slot);
                encoder.copy_texture_to_buffer(
                    wgpu::TexelCopyTextureInfo { texture: &target.texture, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                    wgpu::TexelCopyBufferInfo {
                        buffer: &readback.buffer,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(readback.padded_bytes_per_row),
                            rows_per_image: Some(readback.height),
                        },
                    },
                    wgpu::Extent3d { width: readback.width, height: readback.height, depth_or_array_layers: 1 },
                );
            }
        }
        let submitted = self.queue.submit(Some(encoder.finish()));
        let previous = self.last_iso_submit.replace(submitted);
        let mut out = Vec::with_capacity(jobs.len());
        for (j, slot) in jobs.iter().zip(slots) {
            let planes = &self.iso[j.id];
            out.push(planes.pending.map(|was| (self.read_after(planes.y.buffer(was), previous.clone()), self.read_after(planes.uv.buffer(was), previous.clone()))));
            if let Some(p) = self.iso.get_mut(j.id) {
                p.pending = Some(slot);
            }
        }
        out
    }

    /// Map a readback buffer and return its rows without padding.
    fn read(&self, readback: &Readback) -> Vec<u8> {
        self.read_after(readback, None)
    }

    /// Read a buffer once `submission` (default: everything submitted) has finished on the GPU.
    fn read_after(&self, readback: &Readback, submission: Option<wgpu::SubmissionIndex>) -> Vec<u8> {
        let slice = readback.buffer.slice(..);
        let (tx, rx) = mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        let _ = self.device.poll(wgpu::PollType::Wait { submission_index: submission, timeout: None });
        let row = (readback.width * readback.bytes_per_pixel) as usize;
        let mut out = Vec::with_capacity(row * readback.height as usize);
        if let (Ok(Ok(())), Ok(data)) = (rx.recv(), slice.get_mapped_range()) {
            for y in 0..readback.height as usize {
                let start = y * readback.padded_bytes_per_row as usize;
                out.extend_from_slice(&data[start..start + row]);
            }
        }
        readback.buffer.unmap();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs a GPU (or lavapipe). Skips quietly when none is available.
    #[test]
    fn nv12_conversion_matches_bt709_limited_range() {
        let Ok(mut c) = Compositor::new(64, 32, 64) else {
            eprintln!("no GPU, skipping");
            return;
        };
        // Top half pure red, bottom half white (canvas clears to black elsewhere).
        let red = c.ensure_texture(None, 1, 1, PixelFormat::Rgba8);
        c.upload(&red, &[255, 0, 0, 255]);
        let white = c.ensure_texture(None, 1, 1, PixelFormat::Rgba8);
        c.upload(&white, &[255, 255, 255, 255]);
        let top = Transform { scale_x: 64.0, scale_y: 16.0, ..Default::default() };
        let bottom = Transform { y: 16.0, scale_x: 64.0, scale_y: 16.0, ..Default::default() };
        let items = [
            DrawItem::plain(&red, 1.0, 1.0, top),
            DrawItem::plain(&white, 1.0, 1.0, bottom),
        ];
        // The preview runs slower than the canvas (asked for every other frame at 60 fps): each
        // one must still come back, on the frame after it was asked for.
        let asked = c.render(&items, None, None, FrameRequest { preview: true, ..Default::default() });
        assert!(asked.preview.is_none());
        let next = c.render(&items, None, None, FrameRequest::default());
        assert!(next.preview.is_some(), "a preview asked for on one frame must arrive on the next");
        let quiet = c.render(&items, None, None, FrameRequest::default());
        assert!(quiet.preview.is_none());

        // Readback is pipelined: the first frame comes back on the second render.
        let first = c.render(&items, None, None, FrameRequest { nv12: true, canvas_rgba: true, ..Default::default() });
        assert!(first.nv12.is_none());
        let out = c.render(&items, None, None, FrameRequest { nv12: true, canvas_rgba: true, ..Default::default() });
        let (y, uv) = out.nv12.unwrap();
        assert_eq!(y.len(), 64 * 32);
        assert_eq!(uv.len(), 32 * 16 * 2);

        let near = |a: u8, b: u8| (i32::from(a) - i32::from(b)).abs() <= 1;
        // Red in BT.709 limited range: Y=63, Cb=102, Cr=240.
        assert!(near(y[4 * 64 + 10], 63), "red Y = {}", y[4 * 64 + 10]);
        assert!(near(uv[(2 * 32 + 5) * 2], 102), "red Cb = {}", uv[(2 * 32 + 5) * 2]);
        assert!(near(uv[(2 * 32 + 5) * 2 + 1], 240), "red Cr = {}", uv[(2 * 32 + 5) * 2 + 1]);
        // White: Y=235, Cb=Cr=128.
        assert!(near(y[28 * 64 + 10], 235), "white Y = {}", y[28 * 64 + 10]);
        assert!(near(uv[(14 * 32 + 5) * 2], 128) && near(uv[(14 * 32 + 5) * 2 + 1], 128));
        // Canvas readback is still plain RGBA.
        let rgba = out.canvas_rgba.unwrap();
        assert_eq!(&rgba[(4 * 64 + 10) * 4..(4 * 64 + 10) * 4 + 4], &[255, 0, 0, 255]);
    }

    #[test]
    fn multiview_puts_each_scene_in_its_cell() {
        let (w, h) = (64u32, 36u32);
        let Ok(mut c) = Compositor::new(w, h, 64) else {
            eprintln!("no GPU, skipping");
            return;
        };
        let colors: [[u8; 4]; 5] = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 255, 255], [255, 255, 0, 255]];
        let texes: Vec<_> = colors.iter().map(|col| {
            let t = c.ensure_texture(None, 1, 1, PixelFormat::Rgba8);
            c.upload(&t, col);
            t
        }).collect();
        // Each scene: its colour on the left half only (the right half stays black), so a
        // scene leaking outside its cell would show.
        let half = Transform { scale_x: w as f32 / 2.0, scale_y: h as f32, ..Default::default() };
        let scenes: Vec<Vec<DrawItem<'_>>> = texes.iter().map(|t| vec![DrawItem::plain(t, 1.0, 1.0, half)]).collect();
        assert!(c.multiview(&scenes, 32).is_none(), "read back on the next call");
        let f = c.multiview(&scenes, 32).expect("the grid from the call before");
        assert_eq!((f.cols, f.cell_width, f.cell_height, f.count), (4, 32, 18, 5));
        assert_eq!((f.width, f.height), (128, 36));
        let px = |x: u32, y: u32| {
            let o = ((y * f.width + x) * 4) as usize;
            [f.data[o], f.data[o + 1], f.data[o + 2]]
        };
        for (i, col) in colors.iter().enumerate() {
            let (cx, cy) = ((i as u32 % 4) * 32, (i as u32 / 4) * 18);
            let left = px(cx + 8, cy + 9);
            let right = px(cx + 24, cy + 9);
            assert!(left.iter().zip(col.iter()).all(|(a, b)| a.abs_diff(*b) < 8), "scene {i} left {left:?}");
            assert!(right.iter().all(|v| *v < 8), "scene {i} right {right:?}");
        }
        // The empty cells in the last row are black.
        assert!(px(64 + 8, 18 + 9).iter().all(|v| *v < 8));
        // Fewer scenes: a new grid shape starts over.
        assert!(c.multiview(&scenes[..2], 32).is_none());
        assert_eq!(c.multiview(&scenes[..2], 32).map(|f| (f.cols, f.width, f.height)), Some((2, 64, 18)));
    }

    #[test]
    fn camera_nv12_is_converted_on_the_gpu() {
        // (height, Y, Cb, Cr) for red in limited range: BT.709 at HD sizes, BT.601 below.
        for (h, y, cb, cr, label) in [(720u32, 63u8, 102u8, 240u8, "709"), (480, 81, 90, 240, "601")] {
            let w = 16u32;
            let Ok(mut c) = Compositor::new(w, h, 64) else {
                eprintln!("no GPU, skipping");
                return;
            };
            // Top half red, bottom half white (Y=235, neutral chroma).
            let mut data = Vec::new();
            for row in 0..h {
                data.extend(std::iter::repeat(if row < h / 2 { y } else { 235 }).take(w as usize));
            }
            for row in 0..h / 2 {
                for _ in 0..w / 2 {
                    let c2: [u8; 2] = if row < h / 4 { [cb, cr] } else { [128, 128] };
                    data.extend_from_slice(&c2);
                }
            }
            let tex = c.ensure_texture(None, w, h, PixelFormat::Nv12);
            c.upload(&tex, &data);
            let full = Transform { scale_x: 1.0, scale_y: 1.0, ..Default::default() };
            let items = [DrawItem::plain(&tex, w as f32, h as f32, full)];
            let out = c.render(&items, None, None, FrameRequest { canvas_rgba: true, ..Default::default() });
            let rgba = out.canvas_rgba.unwrap();
            let px = |x: u32, yy: u32| {
                let o = ((yy * w + x) * 4) as usize;
                [rgba[o], rgba[o + 1], rgba[o + 2]]
            };
            let near = |a: [u8; 3], b: [u8; 3]| a.iter().zip(b).all(|(p, q)| (i32::from(*p) - i32::from(q)).abs() <= 3);
            assert!(near(px(8, h / 8), [255, 0, 0]), "{label} red = {:?}", px(8, h / 8));
            assert!(near(px(8, h - h / 8), [255, 255, 255]), "{label} white = {:?}", px(8, h - h / 8));
        }
    }

    #[test]
    fn effect_transitions_go_from_old_to_new() {
        let (w, h) = (64u32, 36u32);
        let Ok(mut c) = Compositor::new(w, h, 64) else {
            eprintln!("no GPU, skipping");
            return;
        };
        let red = c.ensure_texture(None, 1, 1, PixelFormat::Rgba8);
        c.upload(&red, &[255, 0, 0, 255]);
        let blue = c.ensure_texture(None, 1, 1, PixelFormat::Rgba8);
        c.upload(&blue, &[0, 0, 255, 255]);
        let full = Transform { scale_x: w as f32, scale_y: h as f32, ..Default::default() };
        let item = |t| DrawItem::plain(t, 1.0, 1.0, full);
        let mut frame = |kind, progress: f32| {
            let t = TransitionDraw { from: vec![item(&red)], kind, progress, show_to: false, overlay: Vec::new() };
            c.render(&[item(&blue)], Some(&t), None, FrameRequest { canvas_rgba: true, ..Default::default() }).canvas_rgba.unwrap()
        };
        let px = |rgba: &[u8], x: u32, y: u32| {
            let o = ((y * w + x) * 4) as usize;
            [rgba[o], rgba[o + 1], rgba[o + 2]]
        };
        let reddish = |p: [u8; 3]| p[0] > 200 && p[2] < 60;
        let blueish = |p: [u8; 3]| p[2] > 200 && p[0] < 60;
        for kind in [TransitionKind::Zoom, TransitionKind::Iris, TransitionKind::Glitch] {
            let start = frame(kind, 0.0);
            let end = frame(kind, 1.0);
            assert!(reddish(px(&start, 32, 18)) && reddish(px(&start, 2, 2)), "{kind:?} start = {:?}", px(&start, 32, 18));
            assert!(blueish(px(&end, 32, 18)) && blueish(px(&end, 2, 2)), "{kind:?} end = {:?}", px(&end, 32, 18));
        }
        let mid = frame(TransitionKind::Iris, 0.5);
        assert!(blueish(px(&mid, 32, 18)), "iris centre = {:?}", px(&mid, 32, 18));
        assert!(reddish(px(&mid, 1, 1)), "iris corner = {:?}", px(&mid, 1, 1));
    }

    /// Not a check: writes mid-transition frames to look at (cargo test -- --ignored).
    #[test]
    #[ignore]
    fn render_transition_samples() {
        let (w, h) = (480u32, 270u32);
        let Ok(mut c) = Compositor::new(w, h, 64) else { return };
        let pattern = |seed: u8| {
            let mut px = Vec::new();
            for y in 0..h {
                for x in 0..w {
                    let stripe = ((x / 40 + y / 40) % 2) as u8;
                    px.extend_from_slice(&[if seed == 0 { 200 } else { 30 } + stripe * 40, (x * 255 / w) as u8, if seed == 0 { 40 } else { 220 } - stripe * 30, 255]);
                }
            }
            px
        };
        let a = c.ensure_texture(None, w, h, PixelFormat::Rgba8);
        c.upload(&a, &pattern(0));
        let b = c.ensure_texture(None, w, h, PixelFormat::Rgba8);
        c.upload(&b, &pattern(1));
        let full = Transform { scale_x: 1.0, scale_y: 1.0, ..Default::default() };
        let item = |t| DrawItem::plain(t, w as f32, h as f32, full);
        let mut sheet = image::RgbaImage::new(w * 4, h * 3);
        for (row, kind) in [TransitionKind::Zoom, TransitionKind::Iris, TransitionKind::Glitch].into_iter().enumerate() {
            for (col, p) in [0.2f32, 0.4, 0.55, 0.8].into_iter().enumerate() {
                let t = TransitionDraw { from: vec![item(&a)], kind, progress: p, show_to: false, overlay: Vec::new() };
                let rgba = c.render(&[item(&b)], Some(&t), None, FrameRequest { canvas_rgba: true, ..Default::default() }).canvas_rgba.unwrap();
                let img = image::RgbaImage::from_raw(w, h, rgba).unwrap();
                image::imageops::replace(&mut sheet, &img, i64::from(col as u32 * w), i64::from(row as u32 * h));
            }
        }
        sheet.save("/tmp/transitions.png").unwrap();
    }
    #[test]
    fn item_effects_change_the_picture() {
        use crate::effects::EffectDesc;
        let (w, h) = (64u32, 36u32);
        let Ok(mut c) = Compositor::new(w, h, 64) else {
            eprintln!("no GPU, skipping");
            return;
        };
        let red = c.ensure_texture(None, 1, 1, PixelFormat::Rgba8);
        c.upload(&red, &[255, 0, 0, 255]);
        let px = |rgba: &[u8], x: u32, y: u32| {
            let o = ((y * w + x) * 4) as usize;
            [rgba[o], rgba[o + 1], rgba[o + 2]]
        };
        let fx = |kind: &str, p: &[f32], c: &[&str]| EffectDesc { kind: kind.into(), p: p.to_vec(), c: c.iter().map(|s| s.to_string()).collect(), ..Default::default() };
        let mut frame = |effects: &[EffectDesc], t: Transform| {
            let item = DrawItem { effects, ..DrawItem::plain(&red, 1.0, 1.0, t) };
            c.render(&[item], None, None, FrameRequest { canvas_rgba: true, ..Default::default() }).canvas_rgba.unwrap()
        };
        let full = Transform { scale_x: w as f32, scale_y: h as f32, ..Default::default() };

        // Invert: red becomes cyan.
        let out = frame(&[fx("invert", &[1.0], &[])], full);
        let p = px(&out, 32, 18);
        assert!(p[0] < 40 && p[1] > 200 && p[2] > 200, "invert = {p:?}");

        // Colour correction: saturation 0 turns red grey.
        let out = frame(&[fx("color", &[0.0, 1.0, 0.0, 1.0, 0.0, 1.0, 0.0], &[])], full);
        let p = px(&out, 32, 18);
        assert!((p[0] as i32 - p[1] as i32).abs() < 8 && p[0] > 20, "greyscale = {p:?}");

        // Chroma key: keyed on red, the red item goes (black canvas shows); keyed on green, it stays.
        let out = frame(&[fx("chromakey", &[0.1, 0.05, 0.1], &["#ff0000"])], full);
        assert!(px(&out, 32, 18)[0] < 30, "keyed out = {:?}", px(&out, 32, 18));
        let out = frame(&[fx("chromakey", &[0.1, 0.05, 0.1], &["#00ff00"])], full);
        assert!(px(&out, 32, 18)[0] > 200, "kept = {:?}", px(&out, 32, 18));

        // LUT: an inverting .cube turns red cyan; a missing file leaves it alone.
        let cube = std::env::temp_dir().join("metrr_invert_test.cube");
        let mut text = String::from("TITLE \"invert\"\nLUT_3D_SIZE 2\n");
        for b in 0..2 {
            for g in 0..2 {
                for r in 0..2 {
                    text.push_str(&format!("{} {} {}\n", 1 - r, 1 - g, 1 - b));
                }
            }
        }
        std::fs::write(&cube, text).unwrap();
        let lut = EffectDesc { file: cube.to_string_lossy().into(), ..fx("lut", &[1.0], &[]) };
        let out = frame(&[lut], full);
        let p = px(&out, 32, 18);
        assert!(p[0] < 40 && p[1] > 200 && p[2] > 200, "LUT invert = {p:?}");
        let missing = EffectDesc { file: "/nope/missing.cube".into(), ..fx("lut", &[1.0], &[]) };
        assert!(px(&frame(&[missing], full), 32, 18)[0] > 200);

        // Background removal with no mask yet keeps the whole picture (and asks for one).
        let out = frame(&[fx("bgremove", &[0.5, 0.1], &[])], full);
        assert!(px(&out, 32, 18)[0] > 200, "kept until a mask arrives");
        // With ONNX Runtime here (METRR_ORT_PATH / METRR_SEG_MODEL), the whole round trip: the
        // small copy is read back, segmented, and the mask (no person in a red square) cuts it out.
        if std::env::var_os("METRR_ORT_PATH").is_some() && std::env::var_os("METRR_SEG_MODEL").is_some() {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
            let mut gone = false;
            while std::time::Instant::now() < until && !gone {
                let out = frame(&[fx("bgremove", &[0.5, 0.1], &[])], full);
                gone = px(&out, 32, 18)[0] < 30;
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            assert!(gone, "the mask came back and removed the (person-less) picture");
        }

        // A disabled effect does nothing.
        let off = EffectDesc { enabled: false, ..fx("invert", &[1.0], &[]) };
        let out = frame(&[off], full);
        assert!(px(&out, 32, 18)[0] > 200);

        // Outer glow spills outside the item (the canvas there is otherwise black).
        let small = Transform { x: 22.0, y: 8.0, scale_x: 20.0, scale_y: 20.0, ..Default::default() };
        let out = frame(&[fx("glow", &[0.0, 8.0, 3.0], &["#00ff00"])], small);
        let inside = px(&out, 32, 18);
        let beside = px(&out, 19, 18);
        assert!(inside[0] > 200 && inside[1] < 60, "glow inside = {inside:?}");
        assert!(beside[1] > 40 && beside[0] < 40, "glow beside = {beside:?}");
        let far = px(&out, 2, 2);
        assert!(far[1] < 10, "glow far = {far:?}");

        // Every effect runs without upsetting the GPU (validation errors panic in wgpu).
        for kind in [
            "rainbow", "wobble", "scanlines", "chroma", "glitch", "kaleido", "swirl", "ripple", "neon", "sepia", "thermal", "nightvision", "vignette",
            "fisheye", "shake", "mask", "blur", "tiltshift", "motion", "zoomblur", "pixelate", "stroke", "shadow", "crt", "vhs", "matrix", "posterize",
            "dither", "ntsc", "interlace", "displace", "gradient", "noise",
        ] {
            let out = frame(&[fx(kind, &[1.0, 4.0, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5], &["#ffffff", "#000000"])], small);
            assert_eq!(out.len(), (w * h * 4) as usize, "{kind}");
        }
        // A custom shader that doesn't compile leaves the item as it was.
        let bad = EffectDesc { code: "return nope;".into(), ..fx("custom", &[], &[]) };
        let out = frame(&[bad.clone()], full);
        assert!(px(&out, 32, 18)[0] > 200);
        let good = EffectDesc { code: "return vec4<f32>(0.0, 0.0, 1.0, color.a);".into(), ..fx("custom", &[], &[]) };
        let out = frame(&[good], full);
        assert!(px(&out, 32, 18)[2] > 200);
        assert!(c.effects.as_ref().unwrap().errors.contains_key(&bad.code));
    }

    #[test]
    fn rounded_corners_cut_the_corners_only() {
        let (w, h) = (64u32, 36u32);
        let Ok(mut c) = Compositor::new(w, h, 64) else {
            eprintln!("no GPU, skipping");
            return;
        };
        let red = c.ensure_texture(None, 1, 1, PixelFormat::Rgba8);
        c.upload(&red, &[255, 0, 0, 255]);
        let full = Transform { scale_x: w as f32, scale_y: h as f32, ..Default::default() };
        let invert = [crate::effects::EffectDesc { kind: "invert".into(), p: vec![1.0], ..Default::default() }];
        for effects in [&[][..], &invert[..]] {
            let item = DrawItem { radius: 12.0, effects, ..DrawItem::plain(&red, 1.0, 1.0, full) };
            let out = c.render(&[item], None, None, FrameRequest { canvas_rgba: true, ..Default::default() }).canvas_rgba.unwrap();
            let px = |x: u32, y: u32| {
                let o = ((y * w + x) * 4) as usize;
                [out[o], out[o + 1], out[o + 2]]
            };
            let lit = |p: [u8; 3]| p.iter().map(|&v| v as u32).sum::<u32>() > 200;
            assert!(!lit(px(0, 0)) && !lit(px(w - 1, h - 1)), "corners cut ({} effects)", effects.len());
            assert!(lit(px(32, 18)) && lit(px(32, 0)) && lit(px(0, 18)), "edges and middle kept ({} effects)", effects.len());
        }
    }

}
