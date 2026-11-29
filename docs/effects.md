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
