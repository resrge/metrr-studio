## Dual Format streams that stay connected

With Dual Format on, Twitch could take the stream and then hang up straight away ("Stream: Write failed: End of file (retrying…)"), over and over, so you never went live. Streaming without Dual Format worked.

- **One encoder for every track.** Twitch's plan names an encoder for each track, and with a processor's graphics switched on (a Ryzen's "AMD Radeon Graphics") it could put the vertical track on those. Metrr now makes every track on the stream's encoder: the one set in Settings → Output, or the one Twitch named for the main track when that's Auto. The log notes when Twitch asked for something else.
- **Twitch only hears about the GPU that encodes the stream**, not every graphics adapter in the PC, so its plan fits the GPU actually doing the work.
- **A late track no longer holds up the stream.** Before, if one track (the vertical one) fell behind, the main picture waited up to 10 seconds for it, and Twitch hung up in the meantime. Now it waits half a second at most.
- **If Twitch keeps closing the stream anyway** (3 times in 2 minutes, each right after connecting), Metrr carries on without the vertical tracks and tells you, then without Enhanced Broadcasting if that still doesn't hold. Dual Format stays on in Settings for next time.
- **Better log:** every time the stream's connection closes, the log says why (Twitch's or the network's error), how long it had been up and each track's bitrate. The once-a-minute health line shows each Enhanced Broadcasting track's bitrate, plus the error while reconnecting. The full plan from Twitch is logged when you go live (each track's size, bitrate, keyframes, B-frames and encoder).
- A video track that gets frames of the wrong size (the vertical canvas changing size while you're live) now reports an error instead of silently sending nothing.
