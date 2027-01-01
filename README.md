# Metrr Studio

A streaming and recording studio with its own native engine. https://metrrstudio.com

```
Electron UI ──collection JSON──▶ Rust engine
                                  ├─ render thread @ canvas FPS
                                  │    sources → wgpu compositor → preview · studio · screenshots
                                  │                              └→ NV12 (GPU) ─┐
                                  ├─ audio mixer (48 kHz) + filters → 6 tracks ┤
                                  └─ outputs (one thread each, FFmpeg)         ▼
                                       stream: NVENC/AMF/QSV/VideoToolbox/x264 + AAC → FLV → RTMP/RTMPS
                                       record: same encoders, multitrack AAC → MP4 / MKV
```

## 0.24.0: clips, captions, plugins, keying, encoders by name, Kick alerts, SRT and WHIP

- **Save Clip**: the last 30 s from the replay buffer, program plus every separate source, in a folder Metrr Cut opens as a project; optional Twitch marker or clip at the press.
- **Sound in the separate source files**: a source on its own can carry a mixer strip's sound (game audio with the Elgato, your mic with the camera), even while the strip is muted.
- **Live captions**: on-device speech to text, as a source, as closed captions on Twitch and as an .srt with recordings.
- **Chroma key, background removal and LUT** source effects.
- **VST3 plugins** on mixer strips, each in its own helper process ([docs/vst3.md](docs/vst3.md)).
- **Streamlabs Desktop** scene collections import.
- **Encoder device per output**: each GPU by name in Settings → Output (`nvenc:1` = the second NVIDIA GPU), and each GPU's video-encode load in the stats panel.
- **The stream comes first**: when the stream drops frames because the encoder it shares with the replay buffer is flat out, the buffer's separate sources stop, then the buffer.
- **Kick alerts**: follows, subs, gifts and Kicks through `server/metrr-auth` (Kick only sends them to a public webhook).
- **SRT and WHIP** stream addresses (Windows).
- **VST3 delay compensation**: strips line up with the slowest plugin.
- **Dual Format streams that stay connected** (the fix made after 0.22.0):
  - Every Enhanced Broadcasting track is made on the stream's encoder, and Twitch is told only about the GPU that encodes (a Ryzen's built-in graphics no longer get a track).
  - A late track holds the stream up half a second at most (it was up to 10 s, long enough for Twitch to hang up).
  - If Twitch still keeps closing the stream, Metrr goes on without the vertical tracks, then without Enhanced Broadcasting, and says so.
  - The log records why each disconnect happened and each track's bitrate.

## 0.23.0: Strata Live Subathon

- **Strata Live Subathon** (Sources → + → Strata Live Subathon: …): design a subathon graphic in Strata 0.21 (File → Subathon Graphic: goal list, goal bar, timer card, how-it-works card or a full overlay, in five styles) and send it with File → Send to Metrr Studio → Live Subathon. Metrr draws it itself with the **live subathon timer** (subs, gifts, bits and raids add time, as set in Settings → Alerts) and your **sub, bit or follow count**: goals tick off, the next one lights up and the bar fills on its own.
- In its properties: Start / Pause / Reset / Add minutes for the timer, which count to use (new subs this stream, total subs, bits this stream, follows, followers, or the number set in Strata) and a number to add to it (handy when a subathon runs over several streams).
- Change the goals, layout or style in Strata and it updates on stream.

## 0.22.0: graphics from Strata, always up to date

- **Strata sources** (Sources → + → Strata: …): graphics sent from Strata with File → Send to Metrr Studio. They stay linked: edits saved in Strata (or made live) update the source in every scene. Animations play with full color and transparency. Right-click → Edit in Strata.

## 0.21.1: fewer dropped frames while recording

- **Settings → Output → Recording encoder** and **Sources on their own**: recordings, the replay buffer and editable-recording sources can use another encoder (an AMD or Intel processor's graphics, say) than the stream, so one GPU encoder isn't making a dozen videos at once. If the chosen one can't start, the recording falls back to the stream's encoder.
- Recordings that share NVENC with an Enhanced Broadcasting stream use preset P4.
- The overload warning counts Enhanced Broadcasting tracks and names the idle encoder to use.

## 0.21.0: Metrr Studio on macOS

Metrr now runs on Macs with **macOS 14.2 (Sonoma) or later**, Intel and Apple silicon, as well as on Windows.

- **Everything except the virtual camera works on a Mac**: display, window and game capture (Apple's ScreenCaptureKit), cameras and capture cards such as the Elgato 4K S (AVFoundation), microphones, **desktop audio and app audio** (Core Audio process taps, with no extra audio driver to install), streaming and recording.
- **Apple VideoToolbox** is the hardware encoder on a Mac (H.264 and HEVC). Auto picks it. Settings → Output only lists encoders a computer can have, so Windows no longer offers VideoToolbox and a Mac doesn't offer NVENC.
- **Game capture (Any fullscreen game)** follows the app in front when its window fills a display.
- **App audio** lists apps by name (Spotify, Discord…) and stores them by bundle id. Browsers and Electron apps play sound from helper processes; those count as the app, and new ones are picked up as they start.
- **Permissions:** macOS asks once each for Screen & System Audio Recording, Camera and Microphone. When something isn't allowed, the source says where to allow it (System Settings → Privacy & Security).
- **The menu bar** has the usual Metrr Studio, Edit and Window menus. ⌘Z / ⌘C / ⌘V undo, copy and paste scene items, or text when you're typing. ⌘Q goes through the same orderly exit as the window's close button.
- **Updates on a Mac:** the app downloads the new version for your Mac's processor, checks it against GitHub's checksum, swaps it in and reopens.
- **OBS import on a Mac** finds OBS's scene collections in ~/Library/Application Support, and brings over macOS Screen Capture, Display Capture and Video Capture Device sources.
- **The virtual camera stays Windows-only for now**: a Mac camera extension has to be signed by Apple, which needs a paid Apple Developer account. The button is hidden on Macs.
- **Not signed by Apple:** the first time, macOS says it can't check the app for malicious software. Open **System Settings → Privacy & Security** and click **Open Anyway** (once). Because each version's signature is new, macOS may ask again for screen recording permission after an update.
- Cutline is found in /Applications on a Mac. Twitch's Enhanced Broadcasting check now gets the real macOS version.

## 0.20.1: smoother Enhanced Broadcasting, better clues for dropped frames

- **Stream resolution** (Settings → Output): send the stream smaller than the canvas. Auto sends 1080p to Twitch and Kick when the canvas is bigger (1440p, 4K); without Enhanced Broadcasting they take 1080p at most, and a 1440p stream at 6–8 Mbps looks worse than 1080p. Recordings keep the full canvas size. The stream is scaled on its own thread, and its bitrate still adapts to the connection.
- **Lighter editable recordings**: each source recorded on its own now uses NVENC's fast preset, no B-frames, and a bitrate that follows its size (at least 4 Mbps) instead of the full recording bitrate. When the stream, the recording and the sources add up to six or more videos at once, Metrr says so when the recording starts.
- **While you're live, sources on their own record only when they're on stream** (Settings → Output → Editable recording, on by default): during a stream, a source with "Record on its own" is recorded while its scene is live (both scenes during a transition) and rests the rest of the time, so the GPU encoder only works on what's actually showing. Recording without streaming records every source the whole time, as before; going live partway through switches it on from then. The files keep stream time, so they still line up: in Cutline each stretch lands where it was live, and timeline.otio (DaVinci Resolve & co.) has one clip per stretch with gaps between. Studio Mode's preview doesn't count as live.
- **Enhanced Broadcasting on PCs with integrated graphics**: Metrr now tells Twitch about the graphics card it actually uses first. Windows listed the processor's built-in graphics first, and Twitch judged the stream by that.

- Enhanced Broadcasting: each video track now scales and encodes on its own thread, side by side, so one slow track no longer holds up the others. Smaller tracks are scaled with area averaging (faster, and sharper when shrinking).
- Once a minute while you're live or recording, the log (Help → open the log folder → app.log) notes each output's encoder, frames, dropped frames and bitrate, and how the renderer keeps up. When frames drop, that shows whether the encoder, the network or the renderer fell behind.
- Why Enhanced Broadcasting fell back to a normal stream is written to the log too.

## 0.20.0: Twitch + Kick chat, multiview, Enhanced Broadcasting, virtual camera

All four stages of 0.20: chat, multiview, Twitch Enhanced Broadcasting and the virtual camera.

- **Virtual camera** (Virtual Cam in Controls, Windows 11): your program shows up as "Metrr Virtual Camera" in Zoom, Discord, Teams, OBS, browsers and other video apps, at 1920×1080, 30 fps. The installer sets it up; while Metrr isn't sending, the camera shows a dark idle picture. Its own small DLL (vcam/) runs in Windows' camera service and reads frames Metrr shares with it.
- **Show on: Both canvases / Main only / Vertical only** (Properties → Vertical canvas): put a source only on the vertical canvas (a "follow me" banner just for Twitch mobile, say) or only on the main one. Vertical-only sources show a "V only" tag in the source list. Available whenever the vertical canvas is on or Dual Format is.

- **Twitch Enhanced Broadcasting** (Settings → Stream, with Twitch as the service): Metrr encodes several qualities itself on your GPU (for example 1080p60, 720p30 and 480p30) and sends them on one connection, so viewers get Twitch's quality options without waiting on Twitch's transcodes. Each time you go live Metrr asks Twitch which tracks suit your PC and connection; you can cap the number of tracks and the total bitrate. The stats panel shows "× N tracks".
- **Dual Format**: also sends the vertical canvas, which Twitch shows to viewers on Twitch mobile. It goes out even when the Vertical pane is hidden; lay it out with the Vertical button.
- If Twitch can't set it up when you go live (unsupported GPU or driver, Twitch unreachable), Metrr streams the usual way and tells you why. Twitch's own warnings (an old driver, say) show when you go live.

- **Multiview** (Multiview button, or Ctrl+M): Program on top (Preview and Program in Studio Mode), and every scene below, live. Click a scene to go live with it (in Studio Mode: to edit it in Preview; double-click sends it to Program), or press 1–9. The live scene has a red frame, Preview a green one. Choose how often the scene pictures update (5–30 fps). Esc goes back to the editor.
- **Multiview projector**: the same view on another monitor or in a window (⛶ on the preview → Multiview), for a second screen or a producer. The engine only draws the extra scene pictures while Multiview or its projector is showing.

- **Kick chat** in the chat panel, live, with Kick emotes and badges, and the 7TV emotes the channel set up for Kick. Signed in with Kick, it's your own channel; signed in with Twitch, type your Kick channel under **Settings → Chat & alerts** to read both.
- **Twitch and Kick together**: one list with a T or K on each message, or All / Twitch / Kick at the top of the panel. Choose where your message goes with the T / K buttons by the chat box; replying goes back to the platform the message came from.
- **Chat and moderate on Kick**: send, reply, delete, 10-minute timeout and ban on your Kick channel. Kick asks you to sign in once more to allow it.
- **Pop-out chat** (⧉ in the panel): chat in its own window, up to three columns (All, Twitch, Kick or Mentions), bigger or smaller text, keep on top. It remembers where you put it.
- **Click to pause**: click the chat to stop it moving while you read; new messages wait and a bar counts them. Click again to catch up.
- **Quick messages**: one-click buttons above the chat box (!discord, !socials, thanks…). ✎ to change them.
- **Chat box source**: show Twitch and Kick, or only one, with an optional T / K mark.
- **Chat box effects**: Star Wars crawl (chat leans back into the distance and fades out), Fade at the top, Slide in, Pop, Typewriter, Glow in, and Float up (each message rises on its own like a bubble). Set the crawl's tilt, where the fade starts, how long bubbles float, and smooth scrolling for the classic look.

## 0.19.0: setup and polish

- **Setup wizard**: on first start (and any time from Settings → Stream → Run the setup wizard). Tell it whether you stream, record or both and where; paste your stream key; test your upload (Twitch's hidden bandwidth test: nobody sees it) or type it in. Metrr picks the encoder, canvas size and frame rate, stream bitrate (leaving a quarter of your upload free, within what the service takes) and recording codec and quality, and explains why.
- **Profiles** (top bar): named sets of Stream, Multistream, Output and Video settings, e.g. "Twitch 1080p60" and "Recording only". Switch in one click (not while live), save the current settings as a new profile, rename or delete. Changes save into the profile you're on; scenes are shared by all profiles.
- **Projector**: the ⛶ button on the preview shows the program full screen on any monitor, or in a window you can resize. In Studio Mode you can project the preview too, and the vertical canvas when it's on. Esc or right-click closes it; double-click toggles full screen.
- Multiview (every scene at once), the virtual camera and Streamlabs import are next.

## 0.18.0: never miss a moment

- **Replay buffer**: the Replay button keeps the last 15 seconds to 5 minutes in memory; Save (or your hotkey, a Stream Deck **Save Replay** key, or `{"op":"replay"}` on the remote API) writes it to an MP4 in the Replays folder at once. Optionally start it whenever you go live, and open each saved replay straight in Cutline (0.25.4 or newer puts it on the timeline). Settings → Output.
- **Multistream** (Settings → Multistream): go live on more places at once. Each destination (Twitch, YouTube, Kick or any RTMP server) has its own key and bitrate and can send the main or the vertical canvas. They start and stop with Go Live; one that fails doesn't stop the others, and each shows in the stats panel.
- **HEVC and AV1 recordings** (Settings → Output → Recording codec): about the same quality at around half the size, on NVIDIA, AMD or Intel GPUs that have them (or in software). Options your PC can't do are greyed out. Streams stay H.264.
- **Split recordings** every 30 minutes to 4 hours: recording never stops, each part is a complete file ("… (part 2)"), so a crash or a full disk can't take a whole 12-hour stream.
- Fixed: a rare startup error ("engineSkips is not defined") when Metrr started very quickly.
- YouTube title and category editing isn't in this version: YouTube's API needs a Google-verified app, which is its own project. Streaming to YouTube works through Multistream or the main stream.

## 0.17.0: your community on screen

- **Chat panel** (the Chat button at the top, or Ctrl+Shift+C): your Twitch chat inside Metrr with 7TV, BetterTTV and FrankerFaceZ emotes, Twitch and 7TV badges, 7TV name paints and pronouns. Type to chat, hover a message to reply, and (on your channel) delete, time out for 10 minutes or ban. An emote picker with search covers your Twitch emotes and all three services.
- **Events panel**: follows, subs, resubs, gift subs, bits and raids as they happen, kept between sessions. Replay any alert, or try each alert type with the Test buttons.
- **Four new sources** under Add → Community:
  - **Chat box**: chat on stream, with the same emotes, badges and paints. Hide bots and !commands, fade old messages, bubbles, newest at the top or bottom.
  - **Alerts**: one queue for all alert types, shown on every Alerts source at once, with sound played through Metrr. Words, sound, image / GIF / video, time on screen and minimums (bits, gift subs, raid size) are set per type in **Settings → Alerts**.
  - **Goal bar**: total followers or subs, or this stream's follows, subs or bits.
  - **Subathon timer**: start, pause, add time; subs (per tier), gift subs, bits, follows and raids add time automatically, with an optional cap.
- **Sign in once more**: chat, alerts and goals use new Twitch permissions, so Metrr asks you to sign in again (Settings → Channel). Without signing in you can still read any channel's chat.
- Kick chat and alerts aren't in this version yet.
- Faster builds: the engine uses thin link-time optimisation, and build-installer.ps1 runs the engine tests with a quick test profile instead of rebuilding everything with full optimisation.

## 0.16.0: vertical editable recordings, undo, lock preview, stats, remux

- **Vertical editable recordings.** With the vertical canvas on, Start Recording records it too, as its own file (Settings → Vertical → "Record the vertical canvas too when I start recording"). In editable mode the folder holds both versions side by side, and Cutline (0.25.3 or newer) asks which one to open: Full size or Vertical. Each opens on its own, so you never load both at once.
- **Undo / redo** (Ctrl+Z, Ctrl+Y or Ctrl+Shift+Z, or the arrows in the Sources dock): moving, resizing, adding, deleting, filters, effects, scenes and bundles. A whole drag is one step. Undo never switches the live scene or moves an audio fader.
- **Lock preview**: the padlock in the preview's corner stops sources being dragged or resized by accident. You can still pick them and edit them in Properties.
- **Stats panel**: click the render readout in the status bar for frame rate, frame time, lagged frames, Metrr's CPU and memory, free disk space, and each running output's bitrate, dropped frames and reconnects.
- **Show recordings** and **Turn MKV recordings into MP4** (Settings → Output). The MP4 is a copy made without re-encoding, so it takes seconds and keeps every audio track and its name. The MKV is left as it is.

## 0.15.4: Twitch sign-in built in

- **Sign in with Twitch** now works out of the box (Settings → Channel): Metrr ships with its own Twitch app, so there's nothing to set up.

## 0.15.3: "Restart to update" fixed

- **Restart to update closed Metrr without installing.** The installer is now started directly (Windows asks for admin once) instead of through a hidden PowerShell window, it waits for Metrr to finish closing properly instead of cutting it off, and it reopens Metrr when it's done.
- The installer now keeps a log, and the next time Metrr opens it tells you whether the update went in, and why not if it didn't.

## 0.15.2: fixes

- Gradient and Noise sources no longer paint over the space kept for their glow, stroke or shadow, and now take rounded corners.
- "Couldn't check for updates" now only blames your connection when it really is the connection. If the servers answered but nothing is published yet, it says so and shows what each one said.

## 0.15.1: updates from metrrstudio.com

- Update checks now use **metrrstudio.com/updates** as the backup to the GitHub release (was resrge.com). Setup for the server is in `server/updates/README.md`; the Kick sign-in helper is in `server/metrr-auth/`.

## 0.15.0: scene audio, rounded corners, settings that fit

- **Scene audio** (button above the mixer, or a strip's ⋯ menu): set each mixer strip Normal, quieter or Off per scene. Switching scenes glides every strip to its new level over the transition's sound fade, so the Starting Soon music (Spotify, a music strip, anything) fades down as the game scene comes in and back up on BRB. While a scene with its own level is live, its strips show **SCENE** and moving the fader sets that scene's level. Older "scene mixes" are converted automatically.
- The fades now run inside the audio engine (even in loudness, eased in and out) instead of stepping from the UI, so they're smooth at any length.
- **Round corners** on any source (Properties → Round corners). Glows, strokes and shadows follow the rounded shape. Costs nothing extra on the GPU.
- **Settings** now has its pages down the left, so every page is visible however small the window is, and long pages scroll.
- **Controls**: Screenshot, Vertical, Studio and Settings sit two to a row, so Settings is never cut off.
- **Fixed: with Vertical on, the main preview flickered and showed the vertical picture.** The vertical frames were being painted into the main preview too (recordings were never affected).

## 0.14.2: hotkeys no longer block typing

- **A hotkey like Shift+S stopped that key working in every other app** while Metrr was open (Windows gives a global hotkey to the app that registered it). Keys you type with (letters, numbers, symbols, Space, Enter, Tab, alone or with just Shift) are no longer taken system-wide. One you already set still works while Metrr's window is in front, and Metrr tells you which to change.
- Picking a new hotkey won't accept a typing key: add Ctrl or Alt (Ctrl+Shift+S), or use F13–F24 or a Stream Deck key.

## 0.14.1: one-click sign-in for stream info

- **No developer apps to register any more.** Sign in to Twitch or Kick with one click, using Metrr's own apps, the way OBS does it. Twitch uses its device-code sign-in (made for desktop apps); Kick goes through Metrr's small sign-in helper on metrrstudio.com, which keeps Kick's app secret off your PC and stores nothing.
- Your own app IDs are still possible under Settings → Channel → Advanced, for people building Metrr themselves.

## 0.14.0: streamer extras, vertical canvas and stream info

Built in, on by default, and each family can be switched off in **Settings → Features** so Metrr doesn't load it at all (handy when gameplay needs every bit of your GPU).

### Effects on any source (Properties → Effects → + Add effect)
- **Colour correction**: brightness, contrast, saturation, gamma, hue, opacity, and a slow hue cycle.
- **Masks**: cut a source to a shape (rectangle, ellipse, rounded, diamond, star, heart), a gradient, or another source's brightness / transparency, with feathered edges. Or **colour-correct just inside** the mask.
- **Stroke, glow & shadow** around cut-out cameras, logos and text.
- **Blur & pixelate**: gaussian / box, tilt-shift, motion, zoom blur; pixelate as squares, hexagons, triangles or dots.
- **Shader effects**: rainbow, wobble, scanlines, chromatic aberration, glitch, kaleidoscope, swirl, ripple, neon edges, invert, sepia, thermal, night vision, vignette, fisheye, shake, plus **your own WGSL shader** (checked before it runs: a typo can't break the stream).
- **Retro**: CRT, VHS, Matrix rain, posterize, dither, NTSC colour bleed, interlace.
- **Noise displace**: heat-haze wobble.
- Effects stack in order (move them up and down), switch on and off, and double-click a slider to reset it. They run on the graphics card at the size the source is shown, and only effects you use are ever built.

### New sources
- **Gradient**: linear, radial or conic, up to four colours, can spin.
- **Noise**: moving clouds, ridges, cells or turbulence for backgrounds and fog.

### Move
- **Show / hide animations** per source: fade, zoom, pop, or slide from any edge. They play however the source is shown or hidden: the eye icon, a hotkey, the Stream Deck.
- **Move transition**: sources that are in both scenes (the same camera, capture or image) glide to their new place and size; the rest cross-fade.
- **Scene as transition**: any scene plays on top while the switch happens underneath at the switch point (like a stinger made from your own sources).

### Vertical canvas (Shorts / TikTok / Reels)
- Press **Vertical** for a second, upright canvas (1080×1920) made from the same scenes. Every source follows your main layout until you place it: drag it on the vertical preview, or use **Fill / Fit width / Top half / Bottom half** in its properties (gameplay on top, camera below in two clicks). **Show on vertical** leaves a source out.
- **Go live** and **Record** on the vertical canvas separately from your main stream (Settings → Vertical: YouTube, TikTok LIVE or any RTMP server; its own encrypted key).

### Stream info (Twitch and Kick)
- Sign in under **Settings → Channel**, then change your **title and category** from the top bar (with category search). While you're live it shows **viewers and uptime**.
- Twitch signs in with a code (no password in Metrr); Kick through your browser. Metrr only asks for permission to read and edit your stream info, and keeps the sign-in encrypted.

## 0.13.4: separate sources record even if they start later

- **Sources that weren't running when you pressed Record now get their own recording too**: a scene with your gameplay that comes up later (you started on Starting Soon), or a camera / capture card that turns off when hidden. Each one starts recording the moment its source starts, and lines up with the stream exactly; Cutline 0.25.1 places it from that point.
- A source that never ran during the recording is simply left out (no empty file).

## 0.13.3: editable recordings get your gameplay on its own

- **Every capture records on its own by default** in an editable recording: Display, Window and Game Capture, cameras and capture cards (like the Elgato 4K S). In Cutline your gameplay is its own clean track, with no camera or overlays baked in, and each camera is its own layer you can move or remove. Untick **Record on its own** on a source to leave it out; media files stay opt-in.
- Sources on their own are recorded **up to your canvas size** (at least 1080p), so 1440p gameplay keeps its detail.
- **No slowdown from recording several sources**: they're all drawn together and read back from the graphics card a frame later, the same way as the main recording, instead of making Metrr wait on each one every frame.
- At most 6 sources record on their own at once (each one is a video encoder on your graphics card); Metrr says which were left out.

## 0.13.2: no more freezes on scene changes

- **The picture froze for about 2 seconds on some scene changes** (sound kept going), most often when leaving a scene with a camera or capture card set to turn off when hidden. Turning a camera off can take its driver a couple of seconds, and Metrr waited for it before drawing the next frame. Cameras and other sources now shut down in the background, so the picture keeps moving.

## 0.13.1: fix for a black preview

- **The preview was black in every scene** in 0.13.0 at 60 fps (or any canvas rate above 30). The new faster preview handling only delivered a picture when it was asked for two frames in a row, and at 60 fps it's asked for every other frame. It now comes back on the next frame whatever the rate. Streams and recordings weren't affected.

## 0.13.0: bug reports, smoother transitions, sound that fades with scenes, lighter on your PC

### Bug reports (Settings → About → Make a bug report…)
- Only what's needed to track a problem down: Metrr's version, your Windows version, CPU, memory, graphics card and driver, displays, Metrr's settings, how many of each source type you use, and Metrr's recent log.
- Names, file paths, stream keys, passwords, your user name and network addresses are taken out. You read it before you share it, and it's never sent anywhere: save it as a file or copy it.
- Errors in Metrr's main process are now written to its log too.

### Smoother transitions
- **No more waiting on the graphics card each frame**: the preview and the video for recording/streaming are read back from the GPU while it draws the next frame, instead of stopping to wait for it. Heavier frames, like Zoom, Iris and Glitch transitions, no longer push frames late.
- Transitions move on the frame clock, so each frame advances the same amount.
- The transition's offscreen pictures are made at startup rather than on the first scene change, so the first transition doesn't hitch.

### Sound fades with scene changes
- **Music or video playing in a scene fades out when you leave it** instead of stopping dead (an intro song in Just Chatting glides down as you go to the next scene). Choose how long under Transition ⋯ → *Sound when changing scenes*: cut, ½ s, 1 s (default), 2 s or 4 s.
- **Scenes with their own mix** (♫ in the mixer) glide to it over the same time, so Spotify or any strip can come down smoothly too.

### Easier and lighter
- The Add Source and Add Audio menus say what the item under the pointer does, in one line at the bottom.
- **Minimized, Metrr does less**: no preview is drawn or copied and the meters stop, while streaming and recording carry on.

### Cutline
- Cutline 0.25 imports editable recordings: every separate source on its own track, overlays rebuilt, every strip on its own audio track, scene changes as markers. Recordings now note each source's own size for that.

## 0.12.0: Stream Deck, remote control, sync offset, and editable recordings

### Stream Deck and remote control (Settings → Remote)
- **Remote control**: turn it on and Metrr listens for apps on this PC (or your network, if you allow it), protected by a password. Five wrong passwords in a row lock that device out for 30 seconds.
- **Stream Deck plugin**: *Install Stream Deck plugin* adds Metrr's actions to the Stream Deck app: **Scene**, **Mute**, **Show / Hide Source**, **Go Live**, **Record**, **Sound Pad**, **Transition** and **Screenshot**. Keys light up to match Metrr: the live scene, muted strips, hidden sources, LIVE and REC. Enter the password once in any key's settings.
- **Touch Portal, Companion, a phone, scripts**: the same connection is a documented WebSocket API (`docs/remote-api.md`): scenes, mute, volume, sources, stream, record, pads, bitrate, screenshot, Studio Mode, with live state updates.

### Sync offset
- Every mixer strip has a **sync offset** (⋯ → Sync offset…, or Voice & filters): delay its sound up to 2 seconds so it lines up with slower video, like a camera or capture card. Strips with an offset show ⏱.

### Editable recording (Settings → Output)
- **For Cutline**: each recording gets its own folder with the recording, **every mixer strip on its own audio track** (named after the strip), the sources you tick **Record on its own** (camera, gameplay…) as **separate videos** that line up frame for frame, the images and text your scenes showed, and a **timeline** of every scene change, move, show and hide.
- Overlays aren't recorded as video, so long streams stay small.
- **timeline.otio** opens the recording and the separate sources as tracks in DaVinci Resolve and other editors that read OpenTimelineIO. The format is described in `docs/editable-recording.md`.

### Fixes
- The mixer's dB scale marks were all stacked at the top (the page's security policy blocked how they were placed). They sit at their levels now.

## 0.11.0: cameras that stay ready, smoother cameras, and a proper exit

### Keep camera on
- **Instant switching for cameras that are slow to wake** (DSLR/mirrorless cameras like Canon, some capture cards). Tick *Keep camera on* in the camera's properties (or right-click the source). Metrr keeps it running even when it's hidden, turned off in a scene, or in no scene at all, so there's no wait for the sensor when you switch to it.
- The status bar shows which cameras are kept on; click it to turn any of them back to normal.
- A camera is now one capture no matter how many scenes use it: toggling *Off when hidden* no longer reopens the camera.

### Smoother camera video
- **Frame pacing**: USB cameras and capture cards deliver frames in uneven bursts, which made 60 fps look stuttery (a frame shown twice, the next one skipped). Metrr now shows each frame at the time the device captured it, evenly spaced, a few milliseconds later. (Set the environment variable `METRR_CAMERA_PACING=0` to turn it off.)
- The render loop keeps a more exact beat, so each frame lands on its own tick.

### A proper exit
- **Exit button** (⏻, top right) and **Ctrl+Q**; the window's X does the same.
- **Asks first** if you're streaming or recording.
- **Shuts down in order, with a progress card**: saves your scenes, finishes the recording (so the file plays), ends the stream, stops app audio helpers, browser sources and chat, then turns off cameras, captures and audio devices.
- **Never left running**: every step has a time limit. If something hangs (a stuck camera driver), it's noted in app.log and Metrr ends itself and its helpers anyway, within 10 seconds.
- **One Metrr at a time**: opening Metrr again brings the open window forward. If the other one is still closing, the new one waits for it (and ends it if it's stuck), then opens. Helpers left behind by a Metrr that didn't close cleanly are ended at the next launch.

## 0.10.0: a new mixer, voice presets, ducking, scene mixes and a soundboard

### A redesigned mixer
- **Console-style channel strips**: tall meters with a dB scale and peak hold, a vertical fader, M / monitor / FX buttons, and the tracks each strip goes to. Each kind of source has its own colour and icon; the device picker sits at the top of the strip and everything else is under ⋯.
- **Stream loudness (LUFS)** at the left of the mixer: a K-weighted reading of your stream track (momentary bar plus a short-term marker), with *too quiet / good / too loud* hints (good is about −18 to −10 LUFS; most streams aim near −14).
- **Fades instead of clicks**: volume changes, mutes and unmutes glide over a few milliseconds.

### Voice & filters
- **One-click presets**: Broadcast voice, Warm, Bright, Noisy room, Gentle, Off.
- **New**: a 4-band **EQ** (low cut, low, presence, air), a **de-esser** that only turns down harsh "s" sounds, and a **limiter** so you never clip. They sit with noise suppression, the gate and the compressor in the order a broadcast chain uses.

### Auto-ducking
- Any strip can dip under others: e.g. Music and the Soundboard drop 12 dB while your mic is talking and come back up smoothly. Set it from ⋯ → Ducking… (amount, how loud the trigger must be, recovery time). A ↓ badge shows on the strip while it's ducked.

### Mixes per scene
- **♫ button in the mixer**: give the live scene its own volumes and mutes. While it's live, your fader moves are saved to it; switching to that scene glides the mixer to its mix, and leaving it glides back to your normal mix. Scenes with their own mix show ♫ in the scene list.

### Soundboard (Mixer → Soundboard tab)
- **Pads for your sounds**: add or drop audio files (mp3, wav, ogg, flac, m4a…), click to play. Several can play at once.
- **Global hotkeys** per pad and for **Stop all**, which work while you're in a game.
- **Its own strip** in the mixer, so the soundboard has its own fader, filters, ducking, monitoring and tracks (leave it off your recording's track if you want).
- Per-pad volume, colour, name and order (right-click a pad).

### Fixes
- Mono audio files (and some others) played silently as media sources: the resampler rejected their channel layout. They play now.

## 0.9.0: giveaways, a smarter Starting Soon, and Metrr's own transitions

### Giveaway widget (+ → Widgets → Giveaway 🎉)
- **Viewers join from Twitch chat** by typing a keyword (default `!enter`). Metrr reads chat anonymously: put your channel name in, no login. Duplicates are ignored; *Subscribers only* (mods and you count too); *Past winners can't win again*.
- **Add names yourself** too: type them, or paste a list (commas or new lines). Remove anyone with ×.
- **Open entries → Close entries → Draw winner** (also *Draw again* and *Reset*), from the properties panel, right-click, or hotkeys (Draw / Open-close / Reset).
- **On stream:** an entry card with the newest names popping in, then a **slot reel** that spins and slows onto the winner (fair pick with a cryptographic random number), then the **winner reveal with confetti**. Draw length is adjustable.

### Starting Soon that runs itself
- **Start over every time this scene goes live**: switch to your Starting Soon scene and the countdown starts by itself (on for the Starting soon and BRB templates).
- **Big finish**: the last 10 seconds punch in with a glow, and zero bursts with a shockwave ring.
- **With transition**: pick the transition used for the automatic switch when it hits zero.

### New transitions (GPU, Metrr-only ✦)
- **Zoom**: punches into the old scene with a motion blur and settles out of a zoom on the new one.
- **Iris**: a circle opens from the middle with a glowing rim.
- **Glitch**: torn slices, colour split, blocky swaps and a flash at the cut.
- Available everywhere transitions are: the default, per-scene overrides, and the countdown's switch.

## 0.8.9: audio monitoring

- **Hear any mixer strip in your headphones or mixer**, like OBS's Audio Monitoring. Each strip (media strips too) has a headphones button: *Monitor off*, *Monitor and output* (you hear it and it's streamed/recorded), or *Monitor only* (you hear it; it isn't streamed or recorded).
- **Monitoring device:** the headphones button at the top of the Audio Mixer picks where monitored audio plays (e.g. a RØDECaster channel). Default is Windows' default playback device. Problems with that device show as a message and turn the button red.
- The device is opened only while something is monitored, resampled to its own rate, and kept ~30 ms behind the mixer.
- Don't monitor a strip that captures the same device you monitor on (e.g. Desktop Audio → default speakers): that's an echo loop.

## 0.8.8: 4K60 cameras the OBS way

- **Cameras and capture cards now arrive as NV12 and are converted to RGB by Metrr's renderer on the GPU**, the way OBS does it. A 4K60 frame is now ~12 MB copied once (it was 33 MB, converted on the GPU, read back and uploaded again). BT.709 colors for HD and up, BT.601 for SD, limited range like cameras send.
- The renderer scales the camera for free, so in NV12 mode the camera keeps its own size (pick a Resolution to choose the device's mode when Metrr controls it; when another app like Elgato Studio controls it, its size is used). The frame-rate part of Resolution still skips extra frames.
- Devices that can't give NV12 fall back to 0.8.6's GPU conversion, then to the CPU.

## 0.8.7

- Camera Resolution adds **3840 × 2160 · 60** and **2560 × 1440 · 60 / 30** (matching a 1440p canvas).

## 0.8.6: smooth capture cards

- **Cameras and capture cards convert on the GPU.** With Elgato Studio controlling the 4K S at 2160p60, Metrr was converting every 4K frame to RGB on the CPU and only managed about 20 fps. The camera reader now uses a Direct3D 11 device and Windows' hardware video processor, which converts *and scales down* to the camera's Resolution setting (e.g. 1920 × 1080) before anything reaches the CPU. Without a usable GPU it falls back to the old way.
- **The camera's Resolution and frame rate are respected even in shared mode:** frames are scaled to the size you pick, and extra frames are skipped when the device runs faster than the rate you pick (a 60 fps card on a "· 30" setting delivers 30).

## 0.8.5: the App Audio crash, fixed at the root

The cause of every App Audio crash (Spotify, Discord, Elgato Studio, and the OBS import): windows-rs's `PROPVARIANT` frees its blob when dropped. The activation settings for per-app capture were passed in one pointing at Metrr's own memory, so each start ended with Windows freeing memory it never allocated, which corrupted the heap (`0xC0000374`, seen in all 7 crash dumps). It's now never freed. App Audio still runs in its helper process as a safety net.

## 0.8.4: App Audio can't crash Metrr, cameras shared with other apps, camera sound

- **The crash, found:** all 7 crash dumps were the same fault, Windows reporting heap corruption (`0xC0000374`) in its audio-session code (`AUDIOSES.DLL`) during per-app capture (App Audio: Discord, Elgato Studio, Spotify…). The import crashed for the same reason: the Anime collection adds Discord's App Audio.
  - **App Audio now runs in its own helper process**, one per strip. If Windows' capture code faults again, only that helper goes down: the strip says so, it's logged in `logs\app.log`, and it restarts by itself (2 s, then 5, 15, 30 s if it keeps failing). Metrr, your scenes and your stream keep running.
  - Two lifetime bugs in that code are fixed as well: the audio client is now released before the event it signals is closed, and the activation settings can no longer be freed while Windows is still reading them.
- **Cameras and capture cards are shared with other apps.** Metrr now opens them through Windows' Frame Server in *shared* mode first, like OBS, so the Elgato 4K S works in Metrr **while Elgato Studio is open**. If a device can't be shared, Metrr falls back to opening it the old way.
- **Camera → Sound:** capture cards send their sound as a separate audio input. Camera properties now have a **Sound** picker that suggests the matching input ("looks like this camera's") and adds it to the Audio Mixer.

## 0.8.3: import diagnostics

- **Step-by-step log** in `%APPDATA%\Metrr Studio\logs\app.log`: each import step, every time cameras/captures/audio devices start, and when the window stops responding. Each line is written *before* the step runs, so after a crash or freeze the last line shows where it stopped.
- **Camera listing never runs on the UI thread** any more (import and the camera picker), and gives up after 8 seconds if a camera driver doesn't answer.
- **Camera errors say why**, with Windows' error code (e.g. "another app is using it", "it was unplugged").

## 0.8.2: cameras and capture cards let go properly, game/window sound

- **Cameras and capture cards (Elgato 4K S…) are released properly.** Metrr used to wait forever for a frame from a card with no signal or one another app had taken. Then it froze (this was the "crash" when importing) and kept running in the background after you closed it, holding the card so Elgato Studio got no video or audio. Now a stop always wakes it, the device is handed back to Windows the moment it's not used (including "Off when hidden"), and Metrr never waits more than 2 seconds on a stuck driver. *Engine change: rebuild with build-installer.cmd.*
- **Capture its sound:** window and game captures have a "Capture its sound" box that adds an App Audio strip for that app (like OBS's "Capture audio"). The OBS importer does this for sources that had Capture audio on.
- **Audio devices in use:** "OS Error -2004287478" now reads "Another app is using … in exclusive mode", with how to turn exclusive mode off in Windows.
- Changing mixer strips closes the old audio streams before opening new ones (an import replaces them all at once).
- The crash-recovery message lists every source instead of stopping at four.

## 0.8.1: crash recovery that names the culprit, OBS import fixes

- **If Metrr closes unexpectedly, the next launch tells you what it was starting** (a camera, screen/window/game capture or audio device) and keeps just those paused, so the app opens normally. Right-click a paused source → *Turn back on* (or *Resume* on a mixer strip), one at a time, to find the one that does it. Paused sources show a warning dot.
- **OBS canvas size:** collections made at another size (e.g. 2560×1440) are scaled to fit Metrr's canvas instead of landing too big. The import report says so; set Canvas to match first if you want it 1:1.
- **One bundle per nested scene:** when a scene places "Overlays" differently (moved a few pixels), it becomes that scene's own placement of the same bundle instead of a second copy (which also loaded every overlay page twice).

## New in Phase 2b (0.8.0): widgets, no account needed

Add them from **+ → Widgets**. They're drawn by Metrr itself (a built-in page through the browser-source pipeline), so there's nothing to log in to and no website to keep open.

- **Starting soon countdown / Be right back timer / Countdown.** Count down for a length (type `5:00`, `1:30:00`, `90s` or `10m`) or **until a time of day** (e.g. 7:00 PM). Optional text to show at zero ("Starting now!") and **Then switch to scene**: go live early on Starting Soon and the stream moves to your main scene by itself. In Studio Mode it switches Program.
- **Stream uptime / Stopwatch.** Uptime resets and starts when you Go Live and stops when the stream ends.
- **Clock.** 12 or 24-hour, optional seconds, `{date}` and `{weekday}` too.
- **Death counter / Counter.** +, −, reset, with any step.
- **Text you write yourself** with tokens: `Starting in {time}`, `Deaths: {count}`, `{time} · {weekday}`.
- **Look:** five ready styles (Clean, Bold outline, Pill, Neon glow, Light card), then any font, size, color, outline, shadow, glow, background and rounded corners. Text shrinks to fit the box.
- **Hotkeys that work in-game:** Start/pause and Reset for timers; +, − and Reset for counters. Click the field and press the keys (Backspace clears). If another app already owns a key, the field turns red.
- **Save as template:** your styled widget goes into the Add menu (★) for next time; × deletes a template.
- Right-click a widget for Start/Pause, Reset or +/−.
- Timers keep the right time across scene switches and even restarts (they're stored as real times, not ticks).

**Note on hotkeys:** like most apps' global hotkeys, the key is taken by Metrr while it's set, so pick combos your game doesn't use (Ctrl+Alt+D, numpad keys, F13–F24 on a Stream Deck or macro keys).

**Test:** add a Starting soon countdown on your Starting Soon scene, set Length to `0:10`, set *Then switch to scene* to your gameplay scene, press Start. It should count down, show "Starting now!" and cut to gameplay. Then add a Death counter, give it a hotkey, switch to another app and press it.

## 0.7.1: per-scene positions for bundles

A bundle can now just *bring* its sources, and each scene decides where they sit.

- **Bundle properties → Positions**: *Same in every scene* (as before) or *Each scene places them on its own*. With the second, move or resize a camera in your Gaming scene and it stays where it was in Just Chatting. Hiding a source is per scene too. Switching back to *Same in every scene* asks first, then puts everything back in the shared spot.
- **Right-click a source inside a bundle → Placement** to do this for one source only: *Position separately in this scene*, *Use the shared position*, or *Make this the shared position*.
- Sources placed separately show a **THIS SCENE** tag in the Sources list, and the eye button tells you whether hiding affects just this scene or all of them.
- What's inside the bundle (adding, removing, renaming, filters, the file or URL) is still shared everywhere. Only position, size, crop, rotation and visibility are per scene.
- *Make a separate copy* keeps this scene's placement, and moving a source out of a bundle keeps it exactly where you see it.

**Test:** put a camera in a bundle, add that bundle to two scenes, set Positions to *Each scene places them on its own*, drag the camera somewhere different in each scene, and switch scenes (or go live and cut between them). It should jump between the two spots with no flicker or reload.

## New in Phase 2a (0.7.0): import from OBS

The **import button** in the Scenes dock (or Settings → Backups → Import from OBS…) brings in an OBS scene collection.
- **Where it looks:** it lists the collections on this PC (from `%APPDATA%\obs-studio\basic\scenes`). **Choose a .json file…** opens one from an overlay pack instead.
- **Scenes:** imported with every source placed exactly as in OBS (alignment, bounding boxes, rotation, crop), plus hidden and locked states.
- **Nested scenes like "Overlays"** become **shared bundles**, so you can edit them in place from any scene. **Audio-only scenes like "Audio"** become mixer strips. Groups become bundles too.
- **Sources:** image, Strata graphic (linked, updates itself), slideshow, media (local files and VLC playlists), browser (URL or local page), text (GDI+ and FreeType), color, display, window and game capture, and video capture devices (matched to your cameras by name).
- **Audio:** desktop and mic devices (matched to your real devices by their Windows ID), Application Audio capture, plus volumes, mute, tracks, and the noise suppression, noise gate, compressor and gain filters.
- **Transition:** Cut, Fade, Slide, Swipe or Stinger, including the stinger video and its switch point.
- **Overlay packs from Etsy:** files that pointed at the creator's PC are found by name in the pack's folder. **Also look in** points it at another folder.
- **Add or replace:** add to your scenes, or replace them. Replacing saves a snapshot first, under Backups.
- **The report** at the end lists what was found, what's missing, and what Metrr can't do yet: video filters such as chroma key, VST plugins, NDI and the like.
- `build-installer.cmd`: double-click it, or run it, to build the installer without PowerShell's script-signing prompt.

**Test:**
1. Import your real OBS collection with **Add**. The Overlays and Audio scenes should show up as a bundle and mixer strips, and Starting should look like it does in OBS.
2. Try an Etsy pack's .json.
3. Compare a few scenes side by side with OBS.

## 0.6.1: moving sources around

- **Drag and drop in the Sources list:**
  - Drag a source up or down to change what's in front.
  - Drop it on the middle of a bundle to put it inside, or drag it out of a bundle the same way.
  - Scenes can be dragged into a new order too.
- **Right-click menus:**
  - **On a source** (in the list or on the canvas): Rename, Hide, Lock, Copy/Paste, Duplicate, Copy/Paste position & size, **Order** (front, forward, backward, back), **Position** (fit, stretch, center, corners, original size), **Move to** (this scene, a bundle, or a new bundle), **Copy to scene**, Refresh/Interact for browser sources, and Remove.
  - **On empty canvas:** Add source and Paste.
  - **On a scene:** Rename, Duplicate, Send to Program (Studio Mode), Move up/down, Delete.
- **Shortcuts:**
  - F2 rename, Ctrl+C / Ctrl+V copy and paste, Ctrl+D duplicate.
  - Ctrl+↑ / Ctrl+↓ move forward or back; add Shift to go all the way to the front or back.
  - Arrow keys nudge (Shift for 10 px), Delete removes.

## New in Phase 1f (0.6.0)

- **Twitch VOD track:** Settings → Output → **Twitch VOD track**. Viewers hear the stream track live, while Twitch saves the VOD track as your VOD and clips.
  - Typical setup: VOD track = Track 2, then turn Track 2 off on your music strip (RØDECaster Music mix, or a Spotify App Audio strip).
  - The setting tells you which strips the VOD will leave out.
  - It's sent the way OBS 30.2+ does it (Enhanced RTMP multitrack audio).
- **Browser source** (Add → Browser): alerts, chat widgets, web overlays, or a local `.html` file.
  - Transparent by default, with page size, custom CSS, **Refresh**, "Refresh when shown", "Unload when hidden" and "Mute page audio".
  - **Interact** opens the page so you can click and type in it (log in to a widget, change its settings).
  - One page is shared by every scene that shows it, so alerts never reload or miss events when you switch scenes.
  - Page sound plays through your speakers, so your Desktop Audio strip puts it on stream.
- **Bundles** (Add → New bundle): build "Overlays" (or "Alerts", "Webcam frame"…) once and add the same bundle to any scene.
  - Expand it in the Sources list to edit what's inside right in the scene you're on. Every scene using it updates, and you never leave the live scene, so no black screen.
  - With a bundle selected, + adds new sources into it. **Belongs to** in Properties moves a source in or out of a bundle, and **Make a separate copy** splits it off for one scene.
  - Sources inside a bundle can be grabbed and moved directly on the canvas.
- **Scene source** (Add → Scene: …): one scene shown inside another, like OBS nested scenes.
- **Asset vault** (Settings → Backups):
  - Every image, video and stinger your scenes use is copied into the vault. If a file is deleted or its folder moved, Metrr puts it back at startup or within 30 seconds while running.
  - Snapshots of your scenes are saved every 10 minutes while editing, and before any restore or import. Restore any of them from the list.
  - **Export scenes…** packs your scenes, bundles and their files into one `.metrrpack` file; **Import pack…** adds them on another PC.

## Phase 1f test checklist

1. **VOD track:** set it to Track 2 and turn Track 2 off on your music strip. Stream to Twitch for a few minutes with music playing, then check the VOD: no music, everything else there.
2. **Browser source:** add your Streamlabs or StreamElements alert-box URL and send a test alert. It should show over your scene with a transparent background, and its sound should come through Desktop Audio.
   - Use **Interact** to click inside a widget.
3. **Bundles:** make an "Overlays" bundle with a few sources, add it to two scenes, then go live on one.
   - Expand the bundle in the live scene and move or hide something. The change is instant on stream with no black screen, and the other scene matches.
4. **Vault:** add an image, wait a few seconds, close Metrr, delete or rename the image's folder, and reopen. The image should be back with a "Restored…" message.
5. **Snapshots:** Settings → Backups → restore an older snapshot.
6. **Export/import:** export, then import the pack on the same or another PC.

## 0.5.2 fix

- **Fixed: Metrr froze ("Not responding") at startup in 0.5.1.** Listing apps for Application Audio read the title of every window, Metrr's own included, while Metrr's main thread waited on it, so each waited for the other. Metrr's own windows are now skipped before any title is read, and the app and window lists run in the background so the interface never waits on them.

## 0.5.1 fixes

- **Application Audio crash fixed.** Captured audio is now requested as 16-bit PCM (what Windows reliably provides) and converted inside Metrr. Before, Metrr asked for 32-bit float and assumed it got it, so playing audio could run past the end of the buffer and crash the app.
  - The app list is built on its own thread.
  - Any fault inside App Audio now shows on its strip and retries instead of closing Metrr.
- **Crash safety:**
  - If Metrr ever closes unexpectedly, App Audio strips start **paused** next time (click Resume on the strip), so one bad source can't crash every launch.
  - Engine errors go to `%APPDATA%\Metrr Studio\logs\engine.log`, and crash dumps stay on your PC (never uploaded). **Settings → About → Open logs folder** opens them.

## New in Phase 1e

- **Studio Mode** (button under Controls): the screen splits into **Preview** (left) and **Program** (right, what's live).
  - Clicking a scene now opens it in Preview, where you can edit it without viewers seeing. The live scene is marked **PROGRAM** in the Scenes list.
  - **Transition** sends Preview to Program using that scene's transition; **Cut** sends it instantly.
  - Exiting Studio Mode keeps the live scene as it is, so nothing changes on stream.
- **Application Audio:** capture one app's sound on its own, so it gets its own volume and tracks. Use **Audio Mixer → + → Application Audio** and pick the app; ♪ marks apps that are playing right now.
  - Capture includes the app's child processes (browsers play sound from those).
  - If the app closes, the strip shows "Waiting for … to start" and picks it back up when it reopens.
  - Needs Windows 10 version 2004 or newer.
- **Audio filters:** the new sliders button on each mixer strip opens Filters. They run in this order, before the volume slider:
  - **Gain:** boost a quiet mic.
  - **Noise suppression (RNNoise):** removes fan, keyboard and room noise.
  - **Noise gate:** silences the mic between words. Set where it opens, plus hold and release.
  - **Compressor:** evens out loud and quiet moments. Set threshold, ratio, make-up gain, attack and release.
  - The panel has its own meter, and the sliders button turns blue when any filter is on.

## Phase 1e test checklist

1. **Studio Mode:** turn it on and click a different scene; Program must not change. Move a source in Preview, then press **Transition**. Try **Cut** too. Do this while recording and check the file only has Program in it.
2. **Application Audio:** play Spotify (or YouTube in Chrome), add Application Audio and pick it. Only that app should move the meter.
   - Close the app and reopen it; the strip should pick it back up by itself.
   - Route it to track 2 only, record tracks 1 and 2, and check the result.
3. **Filters on your RØDECaster mic strip:**
   - Turn on noise suppression with a fan running.
   - Set the gate so it opens when you talk and closes when you stop.
   - Add the compressor (−18 dB, 4:1), shout and talk quietly, then compare.
4. Filter settings and app strips should still be there after restarting Metrr.

## One-time setup

You need **LLVM** (`winget install LLVM.LLVM`, then open a new terminal). FFmpeg (about 90 MB) is downloaded automatically into `third_party/ffmpeg` on the first build. If you already set up an earlier phase, there's nothing new to do (new Rust crates download on the first build).

```
npm install
npm run dev
```

## Building the installer

Like the other resrge apps: electron-builder packages the app, then Inno Setup turns it into a normal Windows installer (Program Files, Start menu, optional desktop icon, uninstaller).

One-time: install **Inno Setup** (`winget install JRSoftware.InnoSetup`). Node, Rust and LLVM you already have from development.

```
.\build-installer.ps1                 # engine (release) → tests → package → installer
.\build-installer.ps1 -SkipTests      # faster
.\build-installer.ps1 -Clean          # wipe dist\ and installer\Output\ first
.\build-installer.ps1 -Publish -Notes "What's new…"   # also create the GitHub release (gh CLI)
```

Output in `installer\Output\`:
- `MetrrStudio-Setup-<version>-build<date>.exe`: the installer.
- `latest.json`: update info for the resrge.com mirror.

How the installed app behaves:
- **Requirements:** 64-bit Windows 10 version 1903 or newer. The Visual C++ runtime is built into the engine, so nothing else needs installing.
- **What it keeps:** settings, scenes and the encrypted stream key stay in `%APPDATA%\Metrr Studio`, and recordings stay in your Videos folder. Uninstalling and upgrading leave both alone.
- **Updates:** installed builds check every 6 hours, first GitHub releases on `resrge/metrr-studio`, then `https://resrge.com/metrr-studio/latest.json`. A new version downloads in the background, then a **Restart to update** button appears in the top bar and under Settings → About.
  - It won't restart while you're live or recording.
  - To use a different repo or mirror, change `updates` in `package.json` and `-GitHubRepo` / `-MirrorBase` in the build script.
- **Not signed yet:** Windows SmartScreen will show "Windows protected your PC" the first time. Click **More info → Run anyway**.

## Building for macOS

On a Mac with **macOS 14.2 or later** (Intel or Apple silicon). One-time setup:

```
xcode-select --install          # Apple's command line tools
brew install node pkgconf       # https://brew.sh
brew install nasm               # Intel Macs only
curl https://sh.rustup.rs -sSf | sh
```

Then, from the project folder:

```
sh scripts/build-mac.sh                # FFmpeg (first time, 5–15 min) → engine → tests → .dmg + .zip
sh scripts/build-mac.sh --skip-tests   # faster
sh scripts/build-mac.sh --publish      # also attach the files to the GitHub release v<version> (gh CLI)
npm run dev                            # develop (after one build-mac.sh, or node scripts/build-engine.js)
```

Output in `dist/`, for the Mac you built on (`x64` = Intel, `arm64` = Apple silicon):
- `MetrrStudio-<version>-build<date>-mac-<arch>.dmg`: open it and drag Metrr Studio to Applications.
- `MetrrStudio-<version>-build<date>-mac-<arch>.zip`: what the in-app updater downloads.
- `latest-mac-<arch>.json`: update info for metrrstudio.com/updates (the Mac version of latest.json).

**GitHub builds them too:** publishing a release (`build-installer.ps1 -Publish`) starts the *Build for macOS* workflow (`.github/workflows/build-mac.yml`), which builds the Intel and Apple silicon versions on GitHub's Macs and attaches the .dmg, .zip and latest-mac json files to the same release, with the same build number as the Windows installer. *Run workflow* on the Actions tab builds them without a release.

How the Mac app behaves:
- **Requirements:** macOS 14.2 (Sonoma) or later. Desktop and app audio use Core Audio process taps, which arrived in 14.2.
- **FFmpeg** is built by `scripts/build-ffmpeg-mac.sh` into `third_party/ffmpeg-mac-<arch>`: FFmpeg 8.1 with VideoToolbox, x264 and libvpx. Its libraries ship next to the engine inside the app.
- **Signing:** ad hoc (no Apple Developer ID), done by `scripts/mac-adhoc-sign.js` after packaging. macOS shows "Apple could not verify…" the first time; **System Settings → Privacy & Security → Open Anyway**.
- **What it keeps:** settings and scenes in `~/Library/Application Support/Metrr Studio`, recordings in your Movies folder.

## Earlier phases

- **1e:** Studio Mode, Application Audio, mixer filters (gain, noise suppression, gate, compressor).
- **1d:** transitions (Cut, Fade, Slide, Swipe, Stinger), Video/Audio File with playlists and its own mixer strip, Image Slideshow, Text, Window Capture and Game Capture.
- **1c:** streaming (Twitch, YouTube, Kick, custom RTMP/RTMPS) with an encrypted key, auto-reconnect and live bitrate changes; NVENC/AMF/QSV/x264 with Auto; 6 audio tracks; MP4/MKV recording; GPU color conversion.
- **1b:** cameras, audio mixer with meters.
- **1a:** GPU compositor, scenes, display and image sources, preview editing.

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
- **macOS:** no virtual camera yet (it needs an Apple-signed camera extension). App audio and desktop audio need macOS 14.2 or later.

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
                     windows_app_audio.rs (per-app audio: WASAPI process loopback),
                     macos.rs (ScreenCaptureKit), macos_camera.rs (AVFoundation),
                     macos_app_audio.rs (Core Audio process taps), unsupported.rs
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
  build-ffmpeg-mac.sh  Builds FFmpeg 8.1 for macOS (VideoToolbox, x264, libvpx)
  build-engine.js    LLVM check, cargo build, copies engine + FFmpeg DLLs / dylibs
  build-mac.sh       macOS: engine → tests → electron-builder → .dmg + .zip → latest-mac-<arch>.json
  mac-adhoc-sign.js  Ad-hoc signature after packaging (macOS)
.github/workflows/build-mac.yml  Builds the Mac versions on GitHub when a release is published
  set-exe-info.js    Icon + version info on MetrrStudio.exe
```
