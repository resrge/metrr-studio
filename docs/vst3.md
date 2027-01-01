# VST3 plugins on mixer strips (0.23)

Open a strip's filters (mixer → ⋯ → Filters) and use **VST3 plugins → Add a plugin…**. Plugins run
after Metrr's own filters (gain, suppression, gate, EQ, compressor, de-esser, limiter), top to bottom.

- **Where Metrr looks:** the standard VST3 folders (Windows: `C:\Program Files\Common Files\VST3` and
  `%LOCALAPPDATA%\Programs\Common\VST3`; macOS: `/Library/Audio/Plug-Ins/VST3` and
  `~/Library/Audio/Plug-Ins/VST3`), plus any folder added with **Add folder…** (kept in
  `settings.json` as `vstFolders`). Finding plugins reads `moduleinfo.json` and never loads them.
- **Its own process:** each plugin is loaded by a helper (`engine/vst-helper.js`, run by Metrr's own
  program as Node). If a plugin crashes, the strip's sound carries on untouched and Metrr starts the
  plugin again after a moment. If a plugin takes longer than 6 ms on a 10 ms block, that block passes
  through unprocessed.
- **Window / Controls:** *Window* opens the plugin's own editor; *Controls* shows simple sliders for its
  parameters. Changes made either way are saved with the strip (`filters.vst[].state`, the plugin's
  own state, base64) and come back next time.
- **Off** unloads the plugin and keeps its settings. Picking a filter preset leaves plugins alone.

Saved in the collection as:

```json
"filters": { "vst": [ { "id": "k3j2x9", "path": "C:\\Program Files\\Common Files\\VST3\\Comp.vst3", "name": "Comp", "enabled": true, "state": "…" } ] }
```

**Delay compensation (0.24):** a plugin that looks ahead reports its latency (shown next to it, in
ms). Every other strip waits the same amount, so a mic through a look-ahead limiter stays together
with game audio and music. Capped at 200 ms. The whole mix is then that much later than the video;
for the usual few milliseconds nobody notices.

Not yet: instruments, sidechains, Audio Units, and VST2.
