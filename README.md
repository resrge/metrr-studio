# Metrr Studio

A streaming and recording studio with its own native engine. https://metrrstudio.com

```
Electron UI ──collection JSON──▶ Rust engine
                                  ├─ render thread @ canvas FPS
                                  │    sources → wgpu compositor → preview · studio · screenshots
                                  │                              └→ NV12 (GPU) ─┐
                                  ├─ audio mixer (48 kHz) + filters → 6 tracks ┤
                                  └─ outputs (one thread each, FFmpeg)         ▼
                                       stream: NVENC/AMF/QSV/x264 + AAC → FLV → RTMP/RTMPS
                                       record: same encoders, multitrack AAC → MP4 / MKV
```

## 0.20.1: the big update (everything since 0.16.0)

### Before you start
- **Sign in again** under Settings → Channel. Chat, alerts and goals need new Twitch permissions, and chatting on Kick needs new Kick permissions. Without signing in again you can still read any Twitch channel's chat.
- New to Metrr? The **setup wizard** opens on first start. You can run it again any time from Settings → Stream.

### Chat and community
- **Chat panel** (the Chat button at the top, or Ctrl+Shift+C): your Twitch chat inside Metrr.
  - 7TV, BetterTTV and FrankerFaceZ emotes, Twitch and 7TV badges, 7TV name paints and pronouns.
  - Type to chat, and hover a message to reply. On your own channel you can also delete messages, time out for 10 minutes or ban.
  - An emote picker with search.
- **Kick chat**, live in the same panel, with Kick emotes and badges and the channel's 7TV emotes.
  - Signed in with Kick, it shows your own channel. Signed in with Twitch, type your Kick channel under Settings → Chat & alerts to read both.
  - On your Kick channel you can send, reply, delete, time out and ban.
- **Twitch and Kick together**:
  - One list with a T or K on each message, or filter to All, Twitch or Kick.
  - The T and K buttons by the chat box choose where your message goes. A reply goes back to the platform the message came from.
- **Pop-out chat** (⧉ in the panel): chat in its own window.
  - Up to three columns, each showing All, Twitch, Kick or Mentions.
  - Text size, keep-on-top, and it remembers where you put it.
- **Click to pause**: click the chat to stop it moving while you read, then click again to catch up.
- **Quick messages**: one-click buttons above the chat box (!discord, !socials…). ✎ edits them.
- **Events panel**: follows, subs, gift subs, bits and raids as they happen, kept between sessions. You can replay any alert, or test each alert type.
- **New sources** under Add → Community:
  - **Chat box**: chat on stream, from Twitch, Kick or both. Effects include a Star Wars crawl, Fade at the top, Slide in, Pop, Typewriter, Glow in and Float up.
  - **Alerts**: one queue for every alert type, with sound, image, GIF or video. Set them up per type in Settings → Chat & alerts.
  - **Goal bar**: followers, subs or bits.
  - **Subathon timer**: subs, gift subs, bits, follows and raids add time, with an optional cap.

### Streaming
- **Twitch Enhanced Broadcasting** (Settings → Stream): Metrr encodes several qualities itself on your GPU and sends them on one connection.
  - Each time you go live, Twitch picks the tracks that suit your PC and connection. You can cap how many there are and the total bitrate.
  - If Twitch can't set it up, Metrr streams the usual way and tells you why.
- **Dual Format**: also sends your vertical canvas, which Twitch shows to viewers on Twitch mobile.
- **Show on: Both canvases / Main only / Vertical only** (Properties → Vertical canvas): put a source on just one canvas, such as a banner only mobile viewers see.
- **Multistream** (Settings → Multistream): go live on Twitch, YouTube, Kick or any RTMP server at once.
  - Each destination has its own key and bitrate, and can send the main or the vertical canvas.
  - One that fails doesn't stop the others.
- **Stream resolution** (Settings → Output): stream smaller than your canvas. On Auto, a 1440p or 4K canvas streams to Twitch and Kick at 1080p. Recordings keep the full size.
- **Profiles** (top bar): named sets of stream, output and video settings, such as "Twitch 1080p60" or "Recording only". Switch in one click.

### Recording
- **Replay buffer**: keeps the last 15 seconds to 5 minutes, ready to save as an MP4.
  - Save with the button, a hotkey, a Stream Deck key or the remote API.
  - It can start whenever you go live, and can open each saved replay in Cutline.
- **HEVC and AV1 recordings**: about the same quality at around half the size, on GPUs that support them.
- **Split recordings**: start a new file every 30 minutes to 4 hours, so a crash or a full disk can't take a whole long stream.
- **Editable recordings** (for Cutline and DaVinci Resolve) are lighter:
  - Sources recorded on their own use a fast encoder preset and a bitrate that matches their size.
  - While you're live, they only record when their scene is on stream. The files still line up in the editor.
  - If six or more videos would be encoding at once, Metrr warns you when the recording starts.

### Production
- **Multiview** (Multiview button, or Ctrl+M): Program, plus Preview in Studio Mode, on top, and every scene live below.
  - Click a scene, or press 1–9, to switch to it.
  - It also works as a projector on another monitor.
- **Projector** (⛶ on the preview): the program full screen on any monitor, or in a window. In Studio Mode you can also project Preview, Multiview or the vertical canvas.
- **Virtual camera** (VirtualCam in Controls, Windows 11): your program shows up as "Metrr Virtual Camera" in Zoom, Discord, Teams, browsers and other video apps. The installer sets it up.

### Fixes and under the hood
- **Enhanced Broadcasting on PCs with built-in graphics:** Metrr now tells Twitch about the graphics card it actually uses.
- **Dropped-frame clues in the log:** once a minute while you're live or recording, app.log notes each output's encoder, frames, drops and bitrate.
- **Startup errors fixed:** two rare errors when Metrr started very quickly.
- **Faster builds:** engine builds use thin link-time optimisation, and the engine tests have a quick test profile.

## Known limits

- **Twitch's "VOD track"** (a separate music-free track for VODs) needs multitrack RTMP, which comes later. For now the stream carries one track.
- **AMD AMF and QuickSync** may ignore live bitrate changes (NVENC and x264 support them).
- **Linux:** Electron ships its own FFmpeg, which clashes with the system one. The Linux port (Phase 3) will link FFmpeg statically. Windows isn't affected.
- **Browser sources** render on the CPU for now (fine for alerts and widgets; a full-screen 60 fps page costs more). A GPU path can come later.
- **Bundles** cover the whole canvas: their sources keep normal canvas positions, so a bundle itself can't be moved or scaled as one piece.
- **The vault** doesn't copy text files or local web pages, since other apps keep rewriting those. A local web page's own images and scripts aren't copied either.
- **Studio Mode:** a media file in the Preview scene plays silently (only Program is heard), and the preview pane updates at about 30 fps.
- Display, window, game and camera frames still travel through the CPU on their way to the GPU.
- **Game Capture** uses Windows Graphics Capture (the same as Window Capture), so it works with almost every game, but a few exclusive-fullscreen games may show black. Switching those to borderless fullscreen fixes it. A hook-based capture may come later.

## Project layout

```
app/                 Electron: main.js (settings, encrypted key, outputs IPC), preload.js, renderer/
engine/src/
  lib.rs             N-API surface
  engine.rs          Render thread: sources, compositing, NV12 hand-off to outputs
  output.rs          FFmpeg encoders + muxers, stream reconnects, live bitrate (record + stream)
  audio.rs           Capture (cpal), resampling, 6-track mixer, meters
  browser.rs         Frame slots for browser sources (frames pushed from Electron)
  filters.rs         Gain, noise suppression (nnnoiseless/RNNoise), noise gate, compressor
  compositor.rs      wgpu compositor, GPU NV12 conversion (with GPU tests)
  media.rs           Media player: FFmpeg decode (libvpx for transparent WebM), playlist, A/V clock
  text.rs            Text rendering (cosmic-text): fonts, outline, shadow, gradient
  scene.rs, sources.rs, preview.rs
  platform/          windows.rs (display, window, game capture), windows_camera.rs (Media Foundation),
                     windows_app_audio.rs (per-app audio: WASAPI process loopback), unsupported.rs
app/browser-sources.js  Off-screen web pages → engine frames, Interact input
app/importers/obs.js OBS scene collection → Metrr scenes, bundles, mixer strips
app/shared/obs-placement.js  OBS position maths (used by the importer and the UI)
app/vault.js         Asset vault: backups, restore, snapshots, .metrrpack export/import
app/updater.js       Update checks (GitHub releases → resrge.com mirror), download, silent install
assets/              App icon (icon.ico, icon.png)
installer/           MetrrStudio.iss (Inno Setup)
build-installer.ps1  Engine → tests → electron-builder → rcedit → Inno Setup → latest.json
scripts/
  setup-ffmpeg.js    Downloads FFmpeg 8.1 (Windows)
  build-engine.js    LLVM check, cargo build, copies engine + FFmpeg DLLs
  set-exe-info.js    Icon + version info on MetrrStudio.exe
```
