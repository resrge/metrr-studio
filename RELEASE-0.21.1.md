## Fewer dropped frames while recording

When you stream and record at the same time, every video comes from one GPU encoder. An Enhanced Broadcasting stream sends several versions of the stream (up to 7 with Dual Format), and the recording, the vertical recording and each source recorded on its own add more. On one NVIDIA card that came to 11 videos at once, more than its encoder keeps up with, so the stream dropped hundreds of frames a minute while recording.

- **Recording encoder** (Settings → Output): recordings, the vertical recording and the replay buffer can use a different encoder from the stream. On a PC with an AMD processor that has graphics (Ryzen 7000 and later), choose **AMD AMF** there: it sits idle otherwise, so the NVIDIA card only does the stream. Intel processors with graphics can use **Intel QuickSync** the same way.
- **Sources on their own** (Settings → Output): sources recorded on their own for editing can use another encoder too. By default they use the recording's.
- If the chosen encoder can't start, the recording falls back to the stream's encoder and Metrr tells you, so you still get the recording.
- When a recording shares the NVIDIA encoder with an Enhanced Broadcasting stream, it uses a slightly faster setting (NVENC preset P4 instead of P5). At recording bitrates it looks the same.
- **Better warning:** when recording starts and one encoder is making 6 or more videos, Metrr says which encoder, how many, and which idle encoder to move the recording to. Enhanced Broadcasting tracks now count one by one (before, the whole stream counted as one).
- Fixed: the log's once-a-minute health line showed negative frame counts after an output restarted.
