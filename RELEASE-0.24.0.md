## Clips, captions, plugins and keying; encoders by name, Kick alerts, SRT and WHIP

### Save Clip, straight into Metrr Cut
- **Save clip** (button, hotkey, Stream Deck action or the remote API) saves the last 30 seconds (Settings → Replay buffer → Save Clip) from the replay buffer: the program and, if editable recordings are on, every source on its own, all over exactly the same moment.
- Each clip gets its own folder (Settings → Clips folder; Videos\Metrr Studio\Clips by default) with a project Metrr Cut opens as is.
- Optional: keep recording a few seconds after the press, and add a Twitch stream marker (or a Twitch clip) at the moment you pressed it. Twitch clips need you to sign in to Twitch again once (Metrr asks for the new clips permission).
- The replay buffer now keeps its video on disk in 10-second pieces instead of in memory, and its separate sources stop at 1080p.

### Sound in the separate source files
- A source on its own can now carry a mixer strip's sound: the Elgato gets the game audio, the camera gets your mic. Pick it in the source's properties (**Sound in its own file**); capture cards and cameras with a matching strip are set up automatically.
- A muted strip still lands in its source's file, so you can bring it back in the edit.

### Live captions
- Speech from a mic turned into text on your own PC (no cloud). Show it with Sources → + → **Live captions**, send it to Twitch as real closed captions (viewers turn them on with CC), and save an .srt next to each recording.
- The speech model (English) downloads the first time you turn captions on.

### Green screen, background removal and LUTs
- New source effects: **Chroma key**, **Remove background** (no green screen needed; it finds you in the camera picture on the GPU and a small AI model) and **LUT** (.cube colour grades).

### VST3 plugins on your mic
- Mixer → Filters → **VST3 plugins**: add your own plugins after Metrr's filters, open their windows or use simple sliders. Each runs in a helper of its own, so a plugin that crashes doesn't take your stream with it.
- Plugins that look ahead (limiters, some noise removal) report how late they make your mic; every other strip now waits the same amount, so your voice and game audio stay together. Up to 200 ms.

### Streamlabs import
- Import → Streamlabs Desktop scene collections come over like OBS ones (scenes, sources, positions, filters where Metrr has a match). Streamlabs widgets are listed so you can add their browser sources by hand.

### Also
- OBS imports bring chroma key, LUT and background-removal filters over as effects.

### Pick the GPU, see how busy it is
- **Settings → Output** lists each graphics card by name ("NVIDIA GeForce RTX 5070 (NVENC)", "AMD Radeon(TM) Graphics (AMF)") for the stream, the recording and sources on their own. A PC with two GPUs from the same maker can pick either one. Choices from before stay as they were.
- **Stats** shows each GPU's video encoder load (Windows' own reading, the same as Task Manager's "Video Encode" graph) and which outputs run on it. The once-a-minute health line in the log has it too.
- The heads-up about one encoder making too many videos now names the busy GPU and the idle one to switch to.

### The stream comes first
- If the stream starts dropping frames because its encoder is flat out, and the replay buffer is encoding on the same GPU, Metrr makes room: first the replay buffer stops keeping sources on their own (clips still get the full program), then, if that wasn't enough, the replay buffer stops. Each time it says what it did and why. The stream and recordings are never touched.

### Kick alerts
- Signed in with Kick, follows, new subs, resubs, gifted subs and Kicks show as alerts, in the events list and on subathon timers, the same as Twitch's. There's a new **Kicks** alert in Settings → Chat & alerts.
- Sign in with Kick again once (Settings → Channel): Kick asks you to allow alerts.

### SRT and WHIP
- **Custom server** now takes `srt://` addresses (the key becomes the stream ID) and WHIP `https://` addresses (the key is the bearer token, if the service gives one). WHIP sends Opus audio and no B-frames, as WebRTC wants. Windows only for now: the Mac build of FFmpeg doesn't have them yet.

### Dual Format streams that stay connected

With Dual Format on, Twitch could take the stream and then hang up straight away ("Stream: Write failed: End of file (retrying…)"), over and over, so you never went live. Streaming without Dual Format worked.

- **One encoder for every track.** Twitch's plan names an encoder for each track, and with a processor's graphics switched on (a Ryzen's "AMD Radeon Graphics") it could put the vertical track on those. Metrr now makes every track on the stream's encoder: the one set in Settings → Output, or the one Twitch named for the main track when that's Auto. The log notes when Twitch asked for something else.
- **Twitch only hears about the GPU that encodes the stream**, not every graphics adapter in the PC, so its plan fits the GPU actually doing the work.
- **A late track no longer holds up the stream.** Before, if one track (the vertical one) fell behind, the main picture waited up to 10 seconds for it, and Twitch hung up in the meantime. Now it waits half a second at most.
- **If Twitch keeps closing the stream anyway** (3 times in 2 minutes, each right after connecting), Metrr carries on without the vertical tracks and tells you, then without Enhanced Broadcasting if that still doesn't hold. Dual Format stays on in Settings for next time.
- **Better log:** every time the stream's connection closes, the log says why (Twitch's or the network's error), how long it had been up and each track's bitrate. The once-a-minute health line shows each Enhanced Broadcasting track's bitrate, plus the error while reconnecting. The full plan from Twitch is logged when you go live (each track's size, bitrate, keyframes, B-frames and encoder).
- A video track that gets frames of the wrong size (the vertical canvas changing size while you're live) now reports an error instead of silently sending nothing.
