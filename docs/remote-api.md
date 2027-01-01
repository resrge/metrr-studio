# Metrr Studio remote control API

Metrr can be controlled over a WebSocket: the Stream Deck plugin uses it, and so can Touch
Portal, Bitfocus Companion (Generic WebSocket), a phone page, or your own scripts.

Turn it on in **Settings → Remote**. It listens on `ws://127.0.0.1:4466` (this PC only) unless
you tick *Allow other devices on my network*. Every connection must sign in with the password
shown there.

## Messages

Everything is JSON text. Add an `id` to any request and the answer carries it back as `re`.

### Sign in (first message, within 10 seconds)

```json
{ "op": "hello", "password": "…", "client": "My script" }
```

Answer: `{ "op": "hello", "ok": true, "app": "Metrr Studio", "version": "0.12.0", "api": 1, "state": { … } }`.
A wrong password closes the connection; five wrong tries in a row lock that address out for 30 s.

### State

After signing in, Metrr sends `{ "op": "state", "state": { … } }` whenever something changes:

```json
{
  "scenes": [{ "id": "s1", "name": "Gameplay", "sources": [{ "id": "i1", "name": "Camera", "type": "camera", "visible": true }] }],
  "program": "s1", "preview": "", "studioMode": false,
  "streaming": false, "recording": false, "bitrateKbps": 6000,
  "strips": [{ "id": "a1", "name": "Mic", "kind": "input", "muted": false, "volumeDb": 0 }],
  "pads": [{ "id": "p1", "name": "Airhorn", "color": "#ff5c8a" }],
  "replayBuffer": { "on": true, "seconds": 120 },
  "clipsFolder": "C:\\Users\\me\\Videos\\Metrr Studio\\Clips"
}
```

Sources inside a bundle are listed with `"bundle": "<bundle name>"`. Ask any time with
`{ "op": "getState" }`.

### Commands

Scenes, strips, sources and pads can be named by id or by name. `value` is optional on
toggles: leave it out to flip, or send `true` / `false`.

| Command | Does |
| --- | --- |
| `{ "op": "scene", "scene": "Gameplay" }` | Switch the live scene (`"preview": true` puts it in Preview in Studio Mode; `"transition": "fade"` for a one-off transition) |
| `{ "op": "transition" }` | Studio Mode: send Preview live (`"cut": true` to cut) |
| `{ "op": "studioMode", "value": true }` | Studio Mode on/off |
| `{ "op": "mute", "strip": "Mic" }` | Mute/unmute a mixer strip |
| `{ "op": "volume", "strip": "Music", "delta": -3 }` | Change a strip's volume by dB (or set it with `"db": -10`). If the live scene has its own level for that strip (Scene audio), that level changes; `strips` in the state shows the level you hear now. Mute works the same way. |
| `{ "op": "source", "source": "Camera", "scene": "Gameplay" }` | Show/hide a source (scene defaults to the live one) |
| `{ "op": "stream", "value": true }` | Go live / end the stream |
| `{ "op": "record" }` | Start/stop recording |
| `{ "op": "pad", "pad": "Airhorn" }` | Play a soundboard pad |
| `{ "op": "stopSounds" }` | Stop every sound pad |
| `{ "op": "bitrate", "delta": 500 }` | Change the live bitrate (or `"kbps": 8000`) |
| `{ "op": "screenshot" }` | Save a screenshot; the answer has the file path |
| `{ "op": "saveClip", "seconds": 30, "after": 0, "label": "", "twitchMarker": true, "twitchClip": false, "source": "api" }` | Save Clip: the last `seconds` (plus `after` seconds after the request) as a clip folder Metrr Cut picks up. Every field is optional; Settings → Output fills the rest. `source` is `deck`, `hotkey`, `app` or `api`. Answer: `{ "folder": "…", "seconds": 30, "editable": true }`, or `"ok": false` with `"Replay buffer is off…"`. The answer comes after the files are written (after `after` seconds plus a moment). |
| `{ "op": "replay" }` | Save Clip with the settings' defaults; the answer has the clip's video file. Kept for older Stream Deck keys and scripts |
| `{ "op": "ping" }` | Answers `{ "op": "pong" }` |

Answer: `{ "op": "result", "re": <id>, "ok": true, "result": … }` or `"ok": false, "error": "…"`.

### Events

When a clip has finished saving (from any trigger), every signed-in client gets
`{ "op": "clip", "clip": { "folder": "…", "label": "…", "seconds": 30, "editable": true } }`.

## Example (Node.js 22+)

```js
const ws = new WebSocket('ws://127.0.0.1:4466');
ws.onopen = () => ws.send(JSON.stringify({ op: 'hello', password: 'your-password', client: 'example' }));
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.op === 'hello' && m.ok) ws.send(JSON.stringify({ id: 1, op: 'scene', scene: 'Just Chatting' }));
  if (m.op === 'result') console.log(m);
};
```
