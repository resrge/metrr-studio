# Effects, custom shaders and stream info

## How effects run

An item with effects is drawn on its own into a texture the size it's shown at (plus room for
glows and shadows). Its effects run one after another on that texture on the GPU, and the result
is drawn on the canvas in the item's place. Items without effects cost nothing extra. A shader is
only built the first time something uses it, and families switched off in **Settings → Features**
are never sent to the engine at all.

- Engine: `engine/src/effects.rs` (passes, texture pool, padding), `engine/src/effects_wgsl.rs`
  (every shader; each one documents its `p0…p15` settings and `c0…c3` colours).
- UI catalogue: `app/shared/effects-catalog.js` (names, settings, defaults, ranges, families).
  `test/effects.test.js` checks it against the engine.
- Gradient and Noise sources are a clear colour source with a generator effect first in the chain.

## Keying and grading (0.23)

- **Chroma key**: removes a key colour (green by default) by its distance in Cb/Cr, with a soft
  edge and spill reduction (what's still near the key colour loses its tint). OBS's Chroma Key
  filter comes over with its settings.
- **Background removal**: no green screen. A 256×256 copy of the source is read back each frame
  and run through MediaPipe Selfie Segmentation (Apache-2.0) by ONNX Runtime (MIT) on a worker
  thread (about 6 ms on two CPU cores); the person mask, smoothed over time, cuts the source out.
  One source used by several items is segmented once. ONNX Runtime and the model sit next to the
  engine (`onnxruntime.dll` / `libonnxruntime.dylib`, `models/selfie_segmentation.onnx`); if
  either is missing the effect leaves the picture alone and Metrr says why once.
- **LUT**: a 3D `.cube` file (sizes 2–128, with `DOMAIN_MIN` / `DOMAIN_MAX`), drawn with
  trilinear interpolation, mixed in by Amount. OBS's Apply LUT filter comes over when it uses a
  `.cube` file.

## Custom shader

Add **Shader effects → Custom shader** and write the body of:

```wgsl
fn effect(uv: vec2<f32>, color: vec4<f32>) -> vec4<f32> {
    // your code
}
```

Available inside:

| Name | What |
|---|---|
| `uv` | Position, 0..1 across the source (plus padding) |
| `color` | The source's colour here (straight alpha) |
| `S(uv)` | Read the source anywhere |
| `P(0)` … `P(3)` | Your four sliders, 0..1 |
| `u.time` | Seconds (wraps every hour) |
| `u.size` | Size in pixels; `u.inv` is 1 / size |
| `hash`, `vnoise`, `fbm`, `luma`, `rgb2hsv`, `hsv2rgb`, `rot` | Helpers |

Example, a scrolling wave:

```wgsl
let w = sin(uv.y * 40.0 + u.time * 4.0) * 0.03 * P(0);
return S(uv + vec2<f32>(w, 0.0));
```

**Apply** (or Ctrl+Enter) checks the code first; a mistake shows the compiler's message and the
source keeps drawing without it.

## Stream info: sign-in

Streamers never register anything: Metrr signs in with its own apps, like OBS does.

- **Twitch**: device-code sign-in with Metrr's public app (the Client ID ships in the app, which
  is fine: it isn't a secret). Scope: `channel:manage:broadcast`.
- **Kick**: Kick needs the app's Client Secret, so the two steps that use it run on Metrr's small
  sign-in helper (`server/metrr-auth`, see its README for setup). It stores nothing.

Publisher setup: fill in `DEFAULT_APPS` in `app/stream-info.js` (Twitch Client ID, Kick Client ID,
helper URL) and deploy the helper. Settings → Channel → Advanced still lets someone use their own
app IDs (with their own Kick secret Metrr talks to Kick directly).

Viewers, uptime and the current title are checked every 30 seconds while signed in (2 minutes
when Metrr is in the background).
