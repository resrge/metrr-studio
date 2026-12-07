## Metrr Studio on macOS

Metrr now runs on Macs with **macOS 14.2 (Sonoma) or later**, Intel and Apple silicon, as well as on Windows.

**Which download?**
- Windows: `MetrrStudio-Setup-…exe`
- Mac with an Intel processor: `…-mac-x64.dmg`
- Mac with Apple silicon (M1, M2, M3…): `…-mac-arm64.dmg`

Apple menu → About This Mac shows which one you have. Open the .dmg and drag Metrr Studio to Applications.

**First launch on a Mac:** Metrr isn't signed by Apple yet, so macOS says it can't verify the app. Open **System Settings → Privacy & Security**, scroll down and click **Open Anyway** (once). macOS then asks for Screen & System Audio Recording, Camera and Microphone access as you use them.

### What works on a Mac
- Display, window and game capture (ScreenCaptureKit)
- Cameras and capture cards such as the Elgato 4K S
- Microphones, **desktop audio and app audio** with no extra audio driver
- Streaming and recording with **Apple VideoToolbox** (H.264 and HEVC), Enhanced Broadcasting fallback, editable recordings, chat, multiview… everything except the virtual camera
- In-app updates: the new version downloads, gets checked and swaps itself in
- Importing OBS scene collections made on a Mac

### Not on Mac yet
- **Virtual camera.** A Mac camera extension has to be signed by Apple, which needs a paid developer account. It stays Windows-only for now.

### Also in 0.21.0
- Settings → Output only lists encoders your computer can have (no "VideoToolbox" on Windows, no NVENC on a Mac).
- Twitch's Enhanced Broadcasting check gets the real macOS version.
- Mac builds are made on GitHub automatically when a release is published (`.github/workflows/build-mac.yml`), or locally with `sh scripts/build-mac.sh`.
