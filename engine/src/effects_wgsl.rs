//! The effect shaders (WGSL). Each effect is a fragment entry point drawn over a full-screen
//! triangle into an offscreen texture the size of the item as shown (plus padding for glows and
//! shadows). Colours are straight (not premultiplied) alpha throughout.
//!
//! Uniforms: `u.p` holds 16 parameters (see `effects.rs` for which is which), `u.c` 4 colours,
//! `u.k` how many render pixels one on-screen pixel is (pixel sizes are multiplied by it).

pub const EFFECTS_WGSL: &str = r#"
struct U {
    size: vec2<f32>,
    inv: vec2<f32>,
    pad: f32,
    k: f32,
    time: f32,
    mode: f32,
    rect: vec4<f32>,
    p: array<vec4<f32>, 4>,
    c: array<vec4<f32>, 4>,
};

@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var aux: texture_2d<f32>;
@group(0) @binding(3) var<uniform> u: U;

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

fn P(i: i32) -> f32 { return u.p[i / 4][i % 4]; }
fn C(i: i32) -> vec4<f32> { return u.c[i]; }
fn S(uv: vec2<f32>) -> vec4<f32> { return textureSampleLevel(tex, samp, uv, 0.0); }
fn A(uv: vec2<f32>) -> vec4<f32> { return textureSampleLevel(aux, samp, uv, 0.0); }
fn px(v: f32) -> f32 { return v * u.k; }
const PI: f32 = 3.14159265;

fn hash(p: vec2<f32>) -> f32 {
    var q = fract(p * vec2<f32>(123.34, 456.21));
    q += dot(q, q + 45.32);
    return fract(q.x * q.y);
}
fn vnoise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let w = f * f * (3.0 - 2.0 * f);
    let a = hash(i);
    let b = hash(i + vec2<f32>(1.0, 0.0));
    let c = hash(i + vec2<f32>(0.0, 1.0));
    let d = hash(i + vec2<f32>(1.0, 1.0));
    return mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
}
fn fbm(p0: vec2<f32>, octaves: i32) -> f32 {
    var p = p0;
    var a = 0.5;
    var s = 0.0;
    var n = 0.0;
    for (var i = 0; i < 8; i++) {
        if (i >= octaves) { break; }
        s += a * vnoise(p);
        n += a;
        p = p * 2.03 + vec2<f32>(17.1, 9.2);
        a *= 0.5;
    }
    return s / max(n, 0.0001);
}
fn luma(c: vec3<f32>) -> f32 { return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)); }
fn over(top: vec4<f32>, under: vec4<f32>) -> vec4<f32> {
    let a = top.a + under.a * (1.0 - top.a);
    if (a <= 0.0001) { return vec4<f32>(0.0); }
    return vec4<f32>((top.rgb * top.a + under.rgb * under.a * (1.0 - top.a)) / a, a);
}
fn rgb2hsv(c: vec3<f32>) -> vec3<f32> {
    let K = vec4<f32>(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    let p = mix(vec4<f32>(c.bg, K.wz), vec4<f32>(c.gb, K.xy), step(c.b, c.g));
    let q = mix(vec4<f32>(p.xyw, c.r), vec4<f32>(c.r, p.yzx), step(p.x, c.r));
    let d = q.x - min(q.w, q.y);
    let e = 1.0e-10;
    return vec3<f32>(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}
fn hsv2rgb(c: vec3<f32>) -> vec3<f32> {
    let K = vec4<f32>(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
    let p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
    return c.z * mix(K.xxx, clamp(p - K.xxx, vec3<f32>(0.0), vec3<f32>(1.0)), c.y);
}
fn hue_rotate(c: vec3<f32>, deg: f32) -> vec3<f32> {
    var h = rgb2hsv(c);
    h.x = fract(h.x + deg / 360.0);
    return hsv2rgb(h);
}
fn rot(v: vec2<f32>, a: f32) -> vec2<f32> {
    let cs = cos(a);
    let sn = sin(a);
    return vec2<f32>(v.x * cs - v.y * sn, v.x * sn + v.y * cs);
}

// ---- Preparation: the source, cropped, into the padded working texture ------------------------
// rect = crop UVs; mode 0 straight alpha, 1 opaque capture, 2 premultiplied (web pages).
@fragment
fn fx_prep(v: VOut) -> @location(0) vec4<f32> {
    let p = v.uv * u.size;
    let inner = max(u.size - vec2<f32>(2.0 * u.pad), vec2<f32>(1.0));
    let q = (p - vec2<f32>(u.pad)) / inner;
    let c = S(mix(u.rect.xy, u.rect.zw, clamp(q, vec2<f32>(0.0), vec2<f32>(1.0))));
    var o = c;
    if (u.mode > 1.5) {
        o = vec4<f32>(select(vec3<f32>(0.0), c.rgb / max(c.a, 0.0001), c.a > 0.0), c.a);
    } else if (u.mode > 0.5) {
        o = vec4<f32>(c.rgb, 1.0);
    }
    let inside = all(q >= vec2<f32>(0.0)) && all(q <= vec2<f32>(1.0));
    // p0: corner radius (working pixels): round the corners before any effect, so a glow or
    // stroke follows the rounded shape.
    if (u.p[0].x > 0.0) {
        let half = inner * 0.5;
        let r = min(u.p[0].x, min(half.x, half.y));
        let d = p - vec2<f32>(u.pad) - half;
        let k = abs(d) - half + vec2<f32>(r);
        let dist = length(max(k, vec2<f32>(0.0))) + min(max(k.x, k.y), 0.0) - r;
        o.a = o.a * clamp(0.5 - dist, 0.0, 1.0);
    }
    return select(vec4<f32>(0.0), o, inside);
}

// ---- Colour --------------------------------------------------------------------------------------
// p0 brightness -1..1, p1 contrast 0..2, p2 saturation 0..2, p3 gamma, p4 hue°, p5 opacity, p6 hue speed °/s
@fragment
fn fx_color(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    var rgb = c.rgb + vec3<f32>(P(0));
    rgb = (rgb - 0.5) * P(1) + 0.5;
    let l = luma(rgb);
    rgb = mix(vec3<f32>(l), rgb, P(2));
    rgb = pow(max(rgb, vec3<f32>(0.0)), vec3<f32>(1.0 / max(P(3), 0.01)));
    rgb = hue_rotate(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), P(4) + P(6) * u.time);
    return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), c.a * P(5));
}

// ---- Shader effects --------------------------------------------------------------------------------
// p0 strength, p1 speed, p2 bands across, p3 angle°
@fragment
fn fx_rainbow(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let d = dot(v.uv - 0.5, vec2<f32>(cos(P(3) * PI / 180.0), sin(P(3) * PI / 180.0)));
    let h = fract(d * P(2) + u.time * P(1));
    let r = hsv2rgb(vec3<f32>(h, 0.8, 1.0));
    return vec4<f32>(mix(c.rgb, c.rgb * 0.35 + r * luma(c.rgb) * 1.3, P(0)), c.a);
}
// p0 amount px, p1 speed, p2 waves
@fragment
fn fx_wobble(v: VOut) -> @location(0) vec4<f32> {
    let t = u.time * P(1);
    let o = vec2<f32>(sin(v.uv.y * P(2) * 6.28 + t), cos(v.uv.x * P(2) * 6.28 + t * 1.3)) * px(P(0)) * u.inv;
    return S(v.uv + o);
}
// p0 spacing px, p1 strength, p2 scroll speed px/s; c0 tint
@fragment
fn fx_scanlines(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let y = v.uv.y * u.size.y + u.time * px(P(2));
    let s = 0.5 + 0.5 * cos(y / max(px(P(0)), 1.0) * 2.0 * PI);
    let dark = mix(vec3<f32>(1.0), C(0).rgb, P(1) * s);
    return vec4<f32>(c.rgb * dark, c.a);
}
// p0 amount px, p1 angle°
@fragment
fn fx_chroma(v: VOut) -> @location(0) vec4<f32> {
    let d = vec2<f32>(cos(P(1) * PI / 180.0), sin(P(1) * PI / 180.0)) * px(P(0)) * u.inv;
    let r = S(v.uv + d);
    let g = S(v.uv);
    let b = S(v.uv - d);
    return vec4<f32>(r.r, g.g, b.b, max(g.a, max(r.a, b.a)));
}
// p0 amount 0..1, p1 speed, p2 block px
@fragment
fn fx_glitch(v: VOut) -> @location(0) vec4<f32> {
    let t = floor(u.time * max(P(1), 0.1) * 8.0);
    let blk = floor(v.uv.y * u.size.y / max(px(P(2)), 2.0));
    let r = hash(vec2<f32>(blk, t));
    var uv = v.uv;
    if (r < P(0) * 0.6) {
        uv.x += (hash(vec2<f32>(t, blk + 3.0)) - 0.5) * 0.15 * P(0);
    }
    let sh = P(0) * 6.0 * u.inv.x * u.k * step(0.7, hash(vec2<f32>(t, 1.0)));
    let c = S(uv);
    return vec4<f32>(S(uv + vec2<f32>(sh, 0.0)).r, c.g, S(uv - vec2<f32>(sh, 0.0)).b, c.a);
}
// p0 segments, p1 spin °/s, p2 zoom
@fragment
fn fx_kaleido(v: VOut) -> @location(0) vec4<f32> {
    let asp = u.size.x / u.size.y;
    var p = (v.uv - 0.5) * vec2<f32>(asp, 1.0);
    let n = max(P(0), 2.0);
    var a = atan2(p.y, p.x) + u.time * P(1) * PI / 180.0;
    let seg = 2.0 * PI / n;
    a = abs((a - seg * floor(a / seg)) - seg * 0.5);
    let r = length(p) / max(P(2), 0.1);
    p = vec2<f32>(cos(a), sin(a)) * r;
    return S(p / vec2<f32>(asp, 1.0) + 0.5);
}
// p0 strength (turns), p1 radius 0..1, p2 centre x, p3 centre y
@fragment
fn fx_swirl(v: VOut) -> @location(0) vec4<f32> {
    let asp = u.size.x / u.size.y;
    let c = vec2<f32>(P(2), P(3));
    var d = (v.uv - c) * vec2<f32>(asp, 1.0);
    let r = length(d);
    let f = max(0.0, 1.0 - r / max(P(1), 0.001));
    d = rot(d, P(0) * 2.0 * PI * f * f);
    return S(d / vec2<f32>(asp, 1.0) + c);
}
// p0 amplitude px, p1 wavelength px, p2 speed
@fragment
fn fx_ripple(v: VOut) -> @location(0) vec4<f32> {
    let d = (v.uv - 0.5) * u.size;
    let r = length(d);
    let w = sin(r / max(px(P(1)), 1.0) * 2.0 * PI - u.time * P(2) * 6.0);
    let o = select(vec2<f32>(0.0), d / r, r > 0.001) * w * px(P(0)) * u.inv;
    return S(v.uv + o);
}
// p0 strength, p1 keep picture 0..1; c0 colour
@fragment
fn fx_neon(v: VOut) -> @location(0) vec4<f32> {
    let e = u.inv;
    let l = luma(S(v.uv - vec2<f32>(e.x, 0.0)).rgb);
    let r = luma(S(v.uv + vec2<f32>(e.x, 0.0)).rgb);
    let t = luma(S(v.uv - vec2<f32>(0.0, e.y)).rgb);
    let b = luma(S(v.uv + vec2<f32>(0.0, e.y)).rgb);
    let g = clamp(length(vec2<f32>(r - l, b - t)) * P(0) * 4.0, 0.0, 1.0);
    let c = S(v.uv);
    return vec4<f32>(c.rgb * P(1) + C(0).rgb * g, c.a);
}
// p0 amount
@fragment
fn fx_invert(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    return vec4<f32>(mix(c.rgb, 1.0 - c.rgb, P(0)), c.a);
}
// ---- Keying and grading (0.23) -----------------------------------------------------------------
// Chroma key (green / blue screen). p0 similarity, p1 smoothness, p2 spill reduction, c0 key colour.
fn chroma_uv(c: vec3<f32>) -> vec2<f32> {
    return vec2<f32>(-0.1146 * c.r - 0.3854 * c.g + 0.5 * c.b, 0.5 * c.r - 0.4542 * c.g - 0.0458 * c.b);
}
@fragment
fn fx_chromakey(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let d = distance(chroma_uv(c.rgb), chroma_uv(C(0).rgb));
    let a = clamp((d - P(0)) / max(P(1), 0.0001), 0.0, 1.0);
    // Spill: what's still close to the key colour loses its colour cast.
    let spill = pow(clamp(d / max(P(2), 0.0001), 0.0, 1.0), 1.5);
    let rgb = mix(vec3<f32>(luma(c.rgb)), c.rgb, spill);
    return vec4<f32>(rgb, c.a * a);
}
// LUT (.cube): aux holds N slices of N×N side by side; p0 amount, p15 N.
fn lut_at(rgb: vec3<f32>, n: f32) -> vec3<f32> {
    let q = clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)) * (n - 1.0);
    let b0 = floor(q.b);
    let b1 = min(b0 + 1.0, n - 1.0);
    let x = q.r + 0.5;
    let y = (q.g + 0.5) / n;
    let lo = A(vec2<f32>((b0 * n + x) / (n * n), y)).rgb;
    let hi = A(vec2<f32>((b1 * n + x) / (n * n), y)).rgb;
    return mix(lo, hi, q.b - b0);
}
@fragment
fn fx_lut(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let n = P(15);
    if (n < 2.0) {
        return c;
    }
    return vec4<f32>(mix(c.rgb, lut_at(c.rgb, n), P(0)), c.a);
}
// Background removal: the small copy for the segmenter (opaque RGB).
@fragment
fn fx_segprep(v: VOut) -> @location(0) vec4<f32> {
    return vec4<f32>(S(v.uv).rgb, 1.0);
}
// ...and the cut-out: aux is the person mask. p0 threshold, p1 softness.
@fragment
fn fx_bgremove(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let m = A(v.uv).r;
    let s = max(P(1), 0.001);
    return vec4<f32>(c.rgb, c.a * smoothstep(P(0) - s, P(0) + s, m));
}
// p0 amount
@fragment
fn fx_sepia(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let s = vec3<f32>(dot(c.rgb, vec3<f32>(0.393, 0.769, 0.189)), dot(c.rgb, vec3<f32>(0.349, 0.686, 0.168)), dot(c.rgb, vec3<f32>(0.272, 0.534, 0.131)));
    return vec4<f32>(mix(c.rgb, min(s, vec3<f32>(1.0)), P(0)), c.a);
}
// p0 amount
@fragment
fn fx_thermal(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let l = luma(c.rgb);
    let h = mix(vec3<f32>(0.0, 0.0, 0.5), vec3<f32>(0.0, 0.0, 1.0), smoothstep(0.0, 0.25, l));
    let h2 = mix(h, vec3<f32>(1.0, 0.0, 0.0), smoothstep(0.25, 0.55, l));
    let h3 = mix(h2, vec3<f32>(1.0, 1.0, 0.0), smoothstep(0.55, 0.85, l));
    let h4 = mix(h3, vec3<f32>(1.0), smoothstep(0.85, 1.0, l));
    return vec4<f32>(mix(c.rgb, h4, P(0)), c.a);
}
// p0 amount, p1 noise
@fragment
fn fx_nightvision(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let n = hash(v.uv * u.size + vec2<f32>(u.time * 61.0, u.time * 17.0)) * P(1);
    let g = vec3<f32>(0.1, 1.0, 0.25) * (luma(c.rgb) * 1.6 + n);
    let vig = 1.0 - smoothstep(0.35, 0.75, length(v.uv - 0.5));
    return vec4<f32>(mix(c.rgb, g * vig, P(0)), c.a);
}
// p0 amount, p1 softness
@fragment
fn fx_vignette(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let d = length((v.uv - 0.5) * vec2<f32>(1.0, u.size.y / u.size.x) * 1.414);
    let m = smoothstep(1.0 - max(P(1), 0.01), 1.0, d * (0.6 + P(0)));
    return vec4<f32>(c.rgb * (1.0 - m * P(0)), c.a);
}
// p0 amount -1..1
@fragment
fn fx_fisheye(v: VOut) -> @location(0) vec4<f32> {
    let d = v.uv - 0.5;
    let r = length(d);
    let f = 1.0 + P(0) * r * r * 2.0;
    return S(0.5 + d / f);
}
// p0 amount px, p1 speed
@fragment
fn fx_shake(v: VOut) -> @location(0) vec4<f32> {
    let t = floor(u.time * max(P(1), 0.1) * 20.0);
    let o = (vec2<f32>(hash(vec2<f32>(t, 1.0)), hash(vec2<f32>(t, 2.0))) - 0.5) * 2.0 * px(P(0)) * u.inv;
    return S(v.uv + o);
}

// ---- Masks -------------------------------------------------------------------------------------------
// p0 mode (0 shape, 1 gradient, 2 source brightness, 3 source alpha), p1 shape (0 rectangle,
// 1 ellipse, 2 rounded, 3 diamond, 4 star, 5 heart), p2/p3 centre, p4/p5 size (0..1),
// p6 corner radius, p7 feather px, p8 invert, p9 rotation°, p10 gradient angle°,
// p11 gradient position, p12 gradient width, p13 radial, p14 use (0 cut out, 1 adjust inside),
// c0 adjust: (brightness, contrast, saturation, hue/360)
fn sd_shape(q0: vec2<f32>, half: vec2<f32>, shape: i32, rad: f32) -> f32 {
    let q = q0;
    if (shape == 1) {
        let k = length(q / max(half, vec2<f32>(0.001)));
        return (k - 1.0) * min(half.x, half.y);
    }
    if (shape == 2) {
        let r = min(rad, min(half.x, half.y));
        let d = abs(q) - half + vec2<f32>(r);
        return length(max(d, vec2<f32>(0.0))) + min(max(d.x, d.y), 0.0) - r;
    }
    if (shape == 3) {
        let n = abs(q) / max(half, vec2<f32>(0.001));
        return (n.x + n.y - 1.0) * min(half.x, half.y) * 0.7071;
    }
    if (shape == 4) {
        let a = atan2(q.y, q.x);
        let r5 = 0.62 + 0.38 * cos(5.0 * (a + PI / 2.0));
        let k = length(q / max(half, vec2<f32>(0.001)));
        return (k - r5) * min(half.x, half.y);
    }
    if (shape == 5) {
        var p = q / max(half, vec2<f32>(0.001));
        p.y = -p.y * 1.1 + 0.25;
        let a = p.x * p.x + p.y * p.y - 0.55;
        return (a * a * a - p.x * p.x * p.y * p.y * p.y) * min(half.x, half.y) * 3.0;
    }
    let d = abs(q) - half;
    return length(max(d, vec2<f32>(0.0))) + min(max(d.x, d.y), 0.0);
}
fn mask_value(uv: vec2<f32>) -> f32 {
    let mode = i32(P(0) + 0.5);
    var m = 1.0;
    if (mode == 0) {
        let c = vec2<f32>(P(2), P(3)) * u.size;
        let q = rot(uv * u.size - c, -P(9) * PI / 180.0);
        let d = sd_shape(q, vec2<f32>(P(4), P(5)) * u.size * 0.5, i32(P(1) + 0.5), px(P(6)));
        m = 1.0 - smoothstep(-max(px(P(7)), 0.5), 0.0, d);
    } else if (mode == 1) {
        var t = 0.0;
        if (P(13) > 0.5) {
            t = length((uv - vec2<f32>(P(2), P(3))) * vec2<f32>(u.size.x / u.size.y, 1.0));
        } else {
            let a = P(10) * PI / 180.0;
            t = dot(uv - 0.5, vec2<f32>(cos(a), sin(a))) + 0.5;
        }
        m = 1.0 - smoothstep(P(11) - P(12) * 0.5, P(11) + P(12) * 0.5 + 0.0001, t);
    } else {
        let inner = max(u.size - vec2<f32>(2.0 * u.pad), vec2<f32>(1.0));
        let q = clamp((uv * u.size - vec2<f32>(u.pad)) / inner, vec2<f32>(0.0), vec2<f32>(1.0));
        let a = A(q);
        m = select(luma(a.rgb) * a.a, a.a, mode == 3);
    }
    return select(m, 1.0 - m, P(8) > 0.5);
}
@fragment
fn fx_mask(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let m = mask_value(v.uv);
    if (P(14) > 0.5) {
        let k = C(0);
        var rgb = c.rgb + vec3<f32>(k.x);
        rgb = (rgb - 0.5) * (1.0 + k.y) + 0.5;
        rgb = mix(vec3<f32>(luma(rgb)), rgb, 1.0 + k.z);
        rgb = hue_rotate(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), k.w * 360.0);
        return vec4<f32>(mix(c.rgb, clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), m), c.a);
    }
    return vec4<f32>(c.rgb, c.a * m);
}

// ---- Blur ------------------------------------------------------------------------------------------
// Separable: mode 0 horizontal, 1 vertical. p0 type (0 gaussian, 1 box), p1 radius px.
// Tilt-shift reuses it: p2 > 0.5 turns it on, p3 centre y, p4 sharp band, p5 fade.
fn blur_radius(uv: vec2<f32>) -> f32 {
    var r = px(P(1));
    if (P(2) > 0.5) {
        let d = abs(uv.y - P(3)) - P(4) * 0.5;
        r *= clamp(d / max(P(5), 0.001), 0.0, 1.0);
    }
    return r;
}
fn blur1(uv: vec2<f32>, dir: vec2<f32>, alpha_only: bool) -> vec4<f32> {
    let r = blur_radius(uv);
    if (r < 0.5) { return S(uv); }
    // About one tap per 2 px (linear filtering fills in between), at most 24 each side.
    let taps = clamp(i32(ceil(r * 0.5)), 2, 24);
    let step = r / f32(taps);
    var acc = vec4<f32>(0.0);
    var wsum = 0.0;
    for (var i = -taps; i <= taps; i++) {
        let x = f32(i) * step;
        var w = 1.0;
        if (P(0) < 0.5) { w = exp(-0.5 * (x * x) / max(r * r / 9.0, 0.0001)); }
        let s = S(uv + dir * x * u.inv);
        // weight colour by alpha so transparent edges don't turn dark
        acc += vec4<f32>(s.rgb * s.a, s.a) * w;
        wsum += w;
    }
    let a = acc.a / wsum;
    return vec4<f32>(select(vec3<f32>(0.0), acc.rgb / max(acc.a, 0.0001), acc.a > 0.0), a);
}
@fragment
fn fx_blur(v: VOut) -> @location(0) vec4<f32> {
    let dir = select(vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), u.mode > 0.5);
    return blur1(v.uv, dir, false);
}
// p0 angle°, p1 length px
@fragment
fn fx_motion(v: VOut) -> @location(0) vec4<f32> {
    let a = P(0) * PI / 180.0;
    let d = vec2<f32>(cos(a), sin(a)) * px(P(1)) * u.inv;
    var acc = vec4<f32>(0.0);
    for (var i = 0; i < 32; i++) {
        let s = S(v.uv + d * (f32(i) / 31.0 - 0.5));
        acc += vec4<f32>(s.rgb * s.a, s.a);
    }
    return vec4<f32>(select(vec3<f32>(0.0), acc.rgb / max(acc.a, 0.0001), acc.a > 0.0), acc.a / 32.0);
}
// p0 centre x, p1 centre y, p2 amount 0..1
@fragment
fn fx_zoomblur(v: VOut) -> @location(0) vec4<f32> {
    let c = vec2<f32>(P(0), P(1));
    var acc = vec4<f32>(0.0);
    for (var i = 0; i < 32; i++) {
        let f = 1.0 - P(2) * 0.5 * f32(i) / 31.0;
        let s = S(c + (v.uv - c) * f);
        acc += vec4<f32>(s.rgb * s.a, s.a);
    }
    return vec4<f32>(select(vec3<f32>(0.0), acc.rgb / max(acc.a, 0.0001), acc.a > 0.0), acc.a / 32.0);
}
// p0 shape (0 squares, 1 hexagons, 2 triangles, 3 dots), p1 size px
@fragment
fn fx_pixelate(v: VOut) -> @location(0) vec4<f32> {
    let s = max(px(P(1)), 2.0);
    let p = v.uv * u.size;
    let shape = i32(P(0) + 0.5);
    var cell = (floor(p / s) + 0.5) * s;
    var inside = 1.0;
    if (shape == 1) {
        let r = vec2<f32>(1.0, 1.7320508) * s;
        let h = r * 0.5;
        let a = (p - r * floor(p / r)) - h;
        let b = (p - h) - r * floor((p - h) / r) - h;
        let ga = p - a;
        let gb = p - b;
        cell = select(gb, ga, dot(a, a) < dot(b, b));
    } else if (shape == 2) {
        let g = floor(p / s);
        let f = fract(p / s);
        let flip = select(f.x > f.y, f.x + f.y > 1.0, (i32(g.x + g.y) & 1) == 1);
        cell = (g + select(vec2<f32>(0.33, 0.66), vec2<f32>(0.66, 0.33), flip)) * s;
    } else if (shape == 3) {
        inside = 1.0 - smoothstep(s * 0.42, s * 0.5, length(p - cell));
    }
    let c = S(cell * u.inv);
    return vec4<f32>(c.rgb, c.a * inside);
}

// ---- Stroke, glow, shadow ------------------------------------------------------------------------
// Alpha blur used by glow and shadow: like fx_blur but carries only alpha (in .a, rgb white).
@fragment
fn fx_alphablur(v: VOut) -> @location(0) vec4<f32> {
    let dir = select(vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), u.mode > 0.5);
    let r = px(P(1));
    if (r < 0.5) { return vec4<f32>(1.0, 1.0, 1.0, S(v.uv).a); }
    let taps = clamp(i32(ceil(r * 0.5)), 2, 24);
    let st = r / f32(taps);
    var acc = 0.0;
    var ws = 0.0;
    for (var i = -taps; i <= taps; i++) {
        let x = f32(i) * st;
        let w = exp(-0.5 * x * x / max(r * r / 9.0, 0.0001));
        acc += S(v.uv + dir * x * u.inv).a * w;
        ws += w;
    }
    return vec4<f32>(1.0, 1.0, 1.0, acc / ws);
}
// Glow: tex = the picture, aux = its blurred alpha. p0 inner, p1 radius, p2 intensity; c0 colour.
@fragment
fn fx_glow(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let b = A(v.uv).a;
    let col = C(0);
    if (P(0) > 0.5) {
        let g = clamp((1.0 - b) * P(2) * 2.0, 0.0, 1.0) * c.a;
        return vec4<f32>(mix(c.rgb, col.rgb, g * col.a), c.a);
    }
    let g = clamp(b * P(2), 0.0, 1.0) * col.a;
    return over(c, vec4<f32>(col.rgb, g));
}
// Shadow: aux = blurred alpha. p0/p1 offset px, p3 opacity; c0 colour.
@fragment
fn fx_shadow(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let off = vec2<f32>(px(P(0)), px(P(1))) * u.inv;
    let b = A(v.uv - off).a;
    return over(c, vec4<f32>(C(0).rgb, b * P(3) * C(0).a));
}
// Stroke: p0 where (0 outside, 1 inside, 2 centred), p1 width px; c0 colour.
@fragment
fn fx_stroke(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let w = max(px(P(1)), 0.5);
    var mx = c.a;
    var mn = c.a;
    for (var ring = 1; ring <= 3; ring++) {
        let r = w * f32(ring) / 3.0;
        for (var i = 0; i < 24; i++) {
            let a = f32(i) / 24.0 * 2.0 * PI;
            let s = S(v.uv + vec2<f32>(cos(a), sin(a)) * r * u.inv).a;
            mx = max(mx, s);
            mn = min(mn, s);
        }
    }
    let col = C(0);
    let mode = i32(P(0) + 0.5);
    if (mode == 1) {
        let band = clamp(c.a - mn, 0.0, 1.0) * col.a;
        return vec4<f32>(mix(c.rgb, col.rgb, band), c.a);
    }
    if (mode == 2) {
        let band = clamp(mx - mn, 0.0, 1.0) * col.a;
        return over(vec4<f32>(col.rgb, band), c);
    }
    return over(c, vec4<f32>(col.rgb, mx * col.a));
}

// ---- Retro ----------------------------------------------------------------------------------------
// p0 curvature, p1 scanlines, p2 shadow mask, p3 vignette, p4 brightness
@fragment
fn fx_crt(v: VOut) -> @location(0) vec4<f32> {
    var uv = v.uv * 2.0 - 1.0;
    uv *= 1.0 + P(0) * 0.25 * dot(uv.yx, uv.yx);
    uv = uv * 0.5 + 0.5;
    if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
    var c = S(uv);
    let line = 0.5 + 0.5 * sin(uv.y * u.size.y / max(u.k, 0.5) * PI);
    c = vec4<f32>(c.rgb * (1.0 - P(1) * 0.5 * (1.0 - line)), c.a);
    let m = i32(v.pos.x) % 3;
    var mask = vec3<f32>(1.0 - P(2) * 0.5);
    mask[m] = 1.0;
    let vig = 1.0 - P(3) * smoothstep(0.4, 0.75, length(uv - 0.5));
    return vec4<f32>(c.rgb * mask * vig * (1.0 + P(4)), c.a);
}
// p0 noise, p1 tracking, p2 colour shift px, p3 speed
@fragment
fn fx_vhs(v: VOut) -> @location(0) vec4<f32> {
    let t = u.time * max(P(3), 0.1);
    var uv = v.uv;
    let band = smoothstep(0.0, 0.02, abs(fract(uv.y - t * 0.15) - 0.5) - 0.46);
    uv.x += (vnoise(vec2<f32>(uv.y * 80.0, t * 6.0)) - 0.5) * 0.02 * P(1) * (1.0 + band * 4.0);
    let sh = px(P(2)) * u.inv.x;
    let c = S(uv);
    let col = vec3<f32>(S(uv + vec2<f32>(sh, 0.0)).r, c.g, S(uv - vec2<f32>(sh, 0.0)).b);
    let n = (hash(uv * u.size + vec2<f32>(t * 97.0)) - 0.5) * P(0);
    return vec4<f32>(col + vec3<f32>(n), c.a);
}
// p0 column px, p1 speed, p2 mix with picture 0..1; c0 colour
fn glyph(cell: vec2<f32>, f: vec2<f32>) -> f32 {
    let g = floor(f * vec2<f32>(5.0, 7.0));
    return step(0.5, hash(cell * 13.1 + g));
}
@fragment
fn fx_matrix(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let s = max(px(P(0)), 4.0);
    let p = v.uv * u.size;
    let col = floor(p.x / s);
    let speed = (0.5 + hash(vec2<f32>(col, 7.0))) * P(1) * 8.0;
    let y = p.y / s - u.time * speed - hash(vec2<f32>(col, 3.0)) * 50.0;
    let row = floor(y);
    let trail = fract(-y / 24.0);
    let change = floor(u.time * 6.0 + hash(vec2<f32>(col, row)) * 10.0);
    let g = glyph(vec2<f32>(col, row + change), fract(vec2<f32>(p.x / s, y)));
    let bright = pow(trail, 3.0) * g;
    let green = C(0).rgb * bright * (0.4 + 0.6 * luma(c.rgb));
    return vec4<f32>(mix(green, c.rgb * 0.25 + green, P(2)), max(c.a, bright * C(0).a));
}
// p0 levels
@fragment
fn fx_posterize(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    let n = max(P(0), 2.0) - 1.0;
    return vec4<f32>(floor(c.rgb * n + 0.5) / n, c.a);
}
// p0 levels, p1 pixel size px
@fragment
fn fx_dither(v: VOut) -> @location(0) vec4<f32> {
    let s = max(px(P(1)), 1.0);
    let cell = floor(v.uv * u.size / s);
    let c = S((cell + 0.5) * s * u.inv);
    let bx = i32(cell.x) & 3;
    let by = i32(cell.y) & 3;
    var bayer = array<f32, 16>(0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
    let t = (bayer[by * 4 + bx] + 0.5) / 16.0 - 0.5;
    let n = max(P(0), 2.0) - 1.0;
    return vec4<f32>(floor((c.rgb + t / n) * n + 0.5) / n, c.a);
}
// p0 colour bleed px
@fragment
fn fx_ntsc(v: VOut) -> @location(0) vec4<f32> {
    let c = S(v.uv);
    var bleed = vec3<f32>(0.0);
    for (var i = 1; i <= 6; i++) {
        bleed += S(v.uv - vec2<f32>(f32(i) * px(P(0)) / 6.0 * u.inv.x, 0.0)).rgb;
    }
    bleed /= 6.0;
    let y = luma(c.rgb);
    let chroma = bleed - vec3<f32>(luma(bleed));
    return vec4<f32>(clamp(vec3<f32>(y) + chroma, vec3<f32>(0.0), vec3<f32>(1.0)), c.a);
}
// p0 amount px, p1 speed
@fragment
fn fx_interlace(v: VOut) -> @location(0) vec4<f32> {
    let row = floor(v.uv.y * u.size.y / max(u.k, 0.5));
    let odd = f32(i32(row) & 1);
    let wob = sin(u.time * P(1) * 30.0);
    return S(v.uv + vec2<f32>(odd * px(P(0)) * wob * u.inv.x, 0.0));
}

// ---- Noise -----------------------------------------------------------------------------------------
// p0 amount px, p1 scale px, p2 speed, p3 octaves
@fragment
fn fx_displace(v: VOut) -> @location(0) vec4<f32> {
    let q = v.uv * u.size / max(px(P(1)), 1.0) + vec2<f32>(u.time * P(2));
    let o = vec2<f32>(fbm(q, i32(P(3))), fbm(q + vec2<f32>(5.2, 1.3), i32(P(3)))) - 0.5;
    return S(v.uv + o * 2.0 * px(P(0)) * u.inv);
}

// ---- Generated sources --------------------------------------------------------------------------
// Gradient: p0 kind (0 linear, 1 radial, 2 conic), p1 angle°, p2 spin °/s, p3 stops (2..4),
// p4..p7 stop positions; c0..c3 colours.
/// For generators: where this pixel is inside the source's own area (0..1; the padding around it
/// is left clear for glows and shadows), and how much of it is inside (rounded corners:
/// radius in u.rect.x, working pixels).
fn gen_area(v: VOut) -> vec3<f32> {
    let p = v.uv * u.size;
    let inner = max(u.size - vec2<f32>(2.0 * u.pad), vec2<f32>(1.0));
    let q = (p - vec2<f32>(u.pad)) / inner;
    let half = inner * 0.5;
    let r = min(max(u.rect.x, 0.0), min(half.x, half.y));
    let k = abs(p - vec2<f32>(u.pad) - half) - half + vec2<f32>(r);
    let dist = length(max(k, vec2<f32>(0.0))) + min(max(k.x, k.y), 0.0) - r;
    return vec3<f32>(q, clamp(0.5 - dist, 0.0, 1.0));
}

@fragment
fn gen_gradient(v: VOut) -> @location(0) vec4<f32> {
    let kind = i32(P(0) + 0.5);
    let a = (P(1) + P(2) * u.time) * PI / 180.0;
    var t = 0.0;
    let area = gen_area(v);
    let inner = max(u.size - vec2<f32>(2.0 * u.pad), vec2<f32>(1.0));
    let asp = inner.x / inner.y;
    let d = (area.xy - 0.5) * vec2<f32>(asp, 1.0);
    if (kind == 1) {
        t = length(d) / (0.5 * length(vec2<f32>(asp, 1.0)));
    } else if (kind == 2) {
        t = fract(atan2(d.y, d.x) / (2.0 * PI) - a / (2.0 * PI));
    } else {
        let dir = vec2<f32>(cos(a), sin(a));
        let ext = 0.5 * (abs(dir.x) * asp + abs(dir.y));
        t = dot(d, dir) / max(ext * 2.0, 0.0001) + 0.5;
    }
    let n = clamp(i32(P(3) + 0.5), 2, 4);
    var col = C(0);
    for (var i = 1; i < 4; i++) {
        if (i >= n) { break; }
        let p0 = P(3 + i);
        let p1 = P(4 + i);
        col = mix(col, C(i), smoothstep(p0, max(p1, p0 + 0.0001), t));
    }
    return vec4<f32>(col.rgb, col.a * area.z);
}
// Noise: p0 kind (0 clouds, 1 ridged, 2 cells, 3 turbulence), p1 scale px, p2 octaves,
// p3 speed, p4 contrast; c0 dark colour, c1 light colour.
fn cells(p: vec2<f32>, t: f32) -> f32 {
    let i = floor(p);
    var d = 9.0;
    for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
            let g = i + vec2<f32>(f32(x), f32(y));
            let o = 0.5 + 0.45 * sin(t + 6.28 * vec2<f32>(hash(g), hash(g + 7.7)));
            d = min(d, length(g + o - p));
        }
    }
    return d;
}
@fragment
fn gen_noise(v: VOut) -> @location(0) vec4<f32> {
    let kind = i32(P(0) + 0.5);
    let area = gen_area(v);
    let q = v.uv * u.size / max(px(P(1)), 1.0);
    let t = u.time * P(3);
    let oct = i32(P(2));
    var n = 0.0;
    if (kind == 1) {
        n = 1.0 - abs(fbm(q + vec2<f32>(t, t * 0.6), oct) * 2.0 - 1.0);
    } else if (kind == 2) {
        n = clamp(cells(q, t * 2.0), 0.0, 1.0);
    } else if (kind == 3) {
        n = abs(fbm(q + vec2<f32>(fbm(q + vec2<f32>(t), oct)) * 2.0, oct) * 2.0 - 1.0);
    } else {
        n = fbm(q + vec2<f32>(t, t * 0.7), oct);
    }
    n = clamp((n - 0.5) * max(P(4), 0.01) + 0.5, 0.0, 1.0);
    let col = mix(C(0), C(1), n);
    return vec4<f32>(col.rgb, col.a * area.z);
}
"#;

/// Wraps your own shader code (Custom shader effect). The body of `effect()` is yours: it gets
/// the pixel's `uv` and colour and returns the new colour; `S(uv)` samples the picture, `P(0..3)`
/// are your four sliders, `u.time` the time in seconds, `u.size` the size in pixels.
pub fn custom_wgsl(body: &str) -> String {
    let head = EFFECTS_WGSL.split("// ---- Preparation").next().unwrap_or_default();
    format!(
        "{head}\nfn effect(uv: vec2<f32>, color: vec4<f32>) -> vec4<f32> {{\n{body}\n}}\n@fragment\nfn fx_custom(v: VOut) -> @location(0) vec4<f32> {{ return effect(v.uv, S(v.uv)); }}\n"
    )
}
