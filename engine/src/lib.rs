//! Metrr Studio engine, Phase 1c: GPU compositor, scenes, camera, audio tracks, FFmpeg outputs.
//!
//! N-API surface used by the Electron app:
//!   engineVersion(), captureSupported(), listDisplays(), listCameras(), listAudioDevices()
//!   startEngine(config, onPreview)  -> Promise<GpuInfo>   starts the render + audio threads
//!   setCollection(json)                                   all scenes + which one is live
//!   setAudio(json)                                        audio sources, volume, mute
//!   getAudioLevels()                -> AudioLevels        meter peaks (sources + tracks)
//!   listEncoders()                  -> Promise<EncoderInfo[]>   which video encoders work here
//!   startOutput(options)            -> Promise<void>      "record" (MP4/MKV) or "stream" (RTMP/S)
//!   stopOutput(id)                  -> Promise<string | null>   (file path for recordings)
//!   setOutputBitrate(id, kbps)                            live bitrate change
//!   saveScreenshot(path)            -> Promise<string>    PNG of the full canvas
//!   stopEngine()                    -> Promise<string | null>  (finishes any recording)
//!   getStatus()                     -> EngineStatus

use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunction;
use napi_derive::napi;

mod audio;
mod browser;
mod captions;
mod compositor;
mod effects;
mod effects_wgsl;
mod engine;
mod filters;
mod gpus;
mod media;
mod motion;
mod remux;
mod output;
mod platform;
pub mod preview;
mod scene;
mod segment;
mod sources;
mod text;
mod virtualcam;
mod vst;

/// A display (monitor) that can be captured.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct DisplayInfo {
    /// 1-based index, as used by display sources.
    pub index: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub refresh_rate: u32,
}

/// An app whose sound can be captured on its own.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct AudioAppInfo {
    /// Executable name, e.g. "Spotify.exe" (what the source stores).
    pub process: String,
    /// A window title, when the app has one (helps tell apps apart).
    pub title: String,
    /// True when the app has an audio session right now (it's playing or recently played).
    pub has_audio: bool,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct WindowInfo {
    pub title: String,
    /// Executable name, e.g. "chrome.exe".
    pub process: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CameraInfo {
    /// Pass this as the camera source's `device`.
    pub id: String,
    pub name: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct AudioDevice {
    /// Pass this as the audio source's `device` (empty string = system default).
    pub name: String,
    pub is_default: bool,
}

#[napi(object)]
pub struct AudioDevices {
    pub inputs: Vec<AudioDevice>,
    pub outputs: Vec<AudioDevice>,
}

#[napi(object)]
pub struct AudioLevel {
    pub id: String,
    /// Post-fader peak [left, right], linear 0..1.
    pub peak: Vec<f64>,
    pub error: Option<String>,
    /// How far ducking has this strip turned down (dB).
    pub duck_db: f64,
}

#[napi(object)]
pub struct AudioLevels {
    pub sources: Vec<AudioLevel>,
    /// Peak of each track's mix, [[left, right] × 6].
    pub tracks: Vec<Vec<f64>>,
    /// Why the monitoring device can't play, if it can't.
    pub monitor_error: Option<String>,
    /// Each track's loudness: [momentary, short-term] LUFS.
    pub loudness: Vec<Vec<f64>>,
}

#[napi(object)]
pub struct EncoderInfo {
    pub id: String,
    pub name: String,
    /// "h264", "hevc" or "av1"
    pub codec: String,
    pub available: bool,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct OutputOptions {
    /// "record" or "stream".
    pub id: String,
    /// For recordings: full file path.
    pub path: Option<String>,
    /// For recordings: "mp4" (default) or "mkv".
    pub container: Option<String>,
    /// For streams: full RTMP(S) URL including the stream key.
    pub url: Option<String>,
    /// "auto" (default), "nvenc", "amf", "qsv" or "x264".
    pub encoder: Option<String>,
    pub bitrate_kbps: u32,
    /// Per audio track (default 160).
    pub audio_bitrate_kbps: Option<u32>,
    /// 0-based audio tracks to include (default [0]).
    pub tracks: Option<Vec<u32>>,
    /// Editable recording: also one audio track per mixer strip, after the mixes.
    pub stems: Option<Vec<StemTrack>>,
    /// Editable recording: record only this source (its engine JSON), at its own size.
    pub source: Option<String>,
    /// With `source`: the mixer strip (audio source id) whose sound goes in the file, kept even
    /// while muted. Unset: video only.
    pub audio_strip: Option<String>,
    /// That strip's name, for the audio track's title.
    pub audio_strip_name: Option<String>,
    /// WHIP streams (an https:// url, 0.24): the bearer token the server wants, if any.
    pub bearer: Option<String>,
    /// Use the vertical canvas (Shorts / TikTok) instead of the main one.
    pub vertical: Option<bool>,
    /// Recordings: "h264" (default), "hevc" or "av1". Streams are always H.264.
    pub codec: Option<String>,
    /// Recordings: start a new file every this many minutes (0 / unset = one file).
    pub segment_minutes: Option<u32>,
    /// Replay buffer (id "replay" or "replay-…"): how many seconds to keep (default 30).
    pub replay_seconds: Option<u32>,
    /// Streams, Enhanced Broadcasting: the video tracks to send, track 0 first.
    pub renditions: Option<Vec<RenditionOptions>>,
    /// A source on its own (`source` set): only record it while it's on the program.
    pub only_live: Option<bool>,
    /// NVENC preset ("p1".."p7") for this output; unset = Metrr's default (p5). Lighter presets
    /// let more encodes share one GPU encoder (a recording next to an Enhanced Broadcasting stream).
    pub preset: Option<String>,
}

/// One video track of an Enhanced Broadcasting stream (from Twitch's GetClientConfiguration).
#[napi(object)]
#[derive(Clone, Debug)]
pub struct RenditionOptions {
    /// 0 = main canvas, 1 = vertical canvas.
    pub canvas: u32,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub keyint_sec: Option<u32>,
    pub b_frames: Option<u32>,
    /// "nvenc", "amf", "qsv", "x264" (default: the output's encoder).
    pub encoder: Option<String>,
    pub preset: Option<String>,
    pub profile: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct StemTrack {
    pub id: String,
    pub name: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct OutputStatus {
    pub id: String,
    pub path: Option<String>,
    /// "starting", "connecting", "live", "recording", "reconnecting", "stopped", "error"
    pub state: String,
    pub encoder: String,
    pub kbps: f64,
    pub frames: f64,
    pub dropped: f64,
    pub seconds: f64,
    pub reconnects: u32,
    pub error: Option<String>,
    /// Enhanced Broadcasting: each video track's bitrate over the last second, in track order.
    pub track_kbps: Vec<f64>,
    /// The render tick of its first frame: separate recordings line up by it.
    pub start_tick: Option<f64>,
    /// A recording in parts: every file written so far.
    pub parts: Vec<String>,
    /// The GPU its video encoder runs on, "nvenc:0" (0.24); "" for software / VideoToolbox.
    pub device: String,
}

/// A downscaled RGBA preview of the canvas.
#[napi(object)]
pub struct PreviewFrame {
    pub width: u32,
    pub height: u32,
    /// Tightly packed RGBA8, width * height * 4 bytes.
    pub data: Buffer,
    /// True for Studio Mode's edit (Preview) pane; false for Program (what goes out).
    pub studio: bool,
    /// The vertical canvas's program picture.
    pub vertical: bool,
    /// Multiview (0.20): every scene in one grid picture, `cols` across, each cell
    /// `cell_width` x `cell_height`, in the order of `scenes` (scene ids).
    pub multiview: bool,
    pub cols: u32,
    pub cell_width: u32,
    pub cell_height: u32,
    pub scenes: Vec<String>,
}

impl PreviewFrame {
    pub(crate) fn plain(width: u32, height: u32, data: Vec<u8>, studio: bool, vertical: bool) -> Self {
        Self { width, height, data: data.into(), studio, vertical, multiview: false, cols: 0, cell_width: 0, cell_height: 0, scenes: Vec::new() }
    }
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct EngineConfig {
    pub canvas_width: u32,
    pub canvas_height: u32,
    pub fps: u32,
    /// Width of preview frames sent to the UI (height follows the canvas aspect).
    pub preview_width: Option<u32>,
}

#[napi(object)]
pub struct GpuInfo {
    pub adapter: String,
    pub backend: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SourceStatus {
    pub id: String,
    pub width: u32,
    pub height: u32,
    pub error: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct EngineStatus {
    pub running: bool,
    pub adapter: String,
    pub backend: String,
    pub canvas_width: u32,
    pub canvas_height: u32,
    pub fps: u32,
    pub render_fps: f64,
    pub frame_ms: f64,
    pub lagged_frames: f64,
    pub outputs: Vec<OutputStatus>,
    pub sources: Vec<SourceStatus>,
    pub last_error: Option<String>,
}


/// Preview callback: JS receives `(frame)`. Queue capped at 2 so a busy UI drops frames.
pub type PreviewCallback =
    ThreadsafeFunction<PreviewFrame, Unknown<'static>, PreviewFrame, Status, false, false, 4>;

fn err(message: String) -> Error {
    Error::new(Status::GenericFailure, message)
}

#[napi]
pub fn engine_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Whether display capture and recording work on this platform yet.
#[napi]
pub fn capture_supported() -> bool {
    platform::SUPPORTED
}

#[napi]
pub fn list_displays() -> Result<Vec<DisplayInfo>> {
    platform::list_displays().map_err(err)
}

// --- startEngine -------------------------------------------------------------------------------

pub struct StartTask {
    config: engine::Config,
    on_preview: Option<PreviewCallback>,
}

impl Task for StartTask {
    type Output = (String, String);
    type JsValue = GpuInfo;

    fn compute(&mut self) -> Result<Self::Output> {
        let cb = self.on_preview.take().ok_or_else(|| err("startEngine was already used".into()))?;
        engine::start(self.config, cb).map_err(err)
    }

    fn resolve(&mut self, _env: Env, (adapter, backend): Self::Output) -> Result<Self::JsValue> {
        Ok(GpuInfo { adapter, backend })
    }
}

/// Writes engine panics (with where they happened) to METRR_LOG_DIR/engine.log, so a problem on
/// someone's PC can be tracked down. Installed once, the first time the engine starts.
fn install_panic_log() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let Some(dir) = std::env::var_os("METRR_LOG_DIR") else { return };
        let path = std::path::PathBuf::from(dir).join("engine.log");
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            use std::io::Write;
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
                let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
                let thread = std::thread::current().name().unwrap_or("unnamed").to_string();
                let _ = writeln!(f, "[{secs}] engine v{} panic on thread '{thread}': {info}", env!("CARGO_PKG_VERSION"));
                let _ = writeln!(f, "{}", std::backtrace::Backtrace::force_capture());
            }
            previous(info);
        }));
    });
}

#[napi]
pub fn start_engine(config: EngineConfig, on_preview: PreviewCallback) -> AsyncTask<StartTask> {
    install_panic_log();
    AsyncTask::new(StartTask {
        config: engine::Config {
            canvas_width: config.canvas_width,
            canvas_height: config.canvas_height,
            fps: config.fps,
            preview_width: config.preview_width.unwrap_or(960).clamp(160, 3840),
        },
        on_preview: Some(on_preview),
    })
}

// Both run off the JS thread: they enumerate other apps' windows and audio sessions, and the
// UI must never wait on another process.
#[napi(ts_return_type = "Promise<WindowInfo[]>")]
pub fn list_windows() -> AsyncTask<EngineTask<Vec<WindowInfo>>> {
    AsyncTask::new(task(platform::list_windows))
}

#[napi(ts_return_type = "Promise<AudioAppInfo[]>")]
pub fn list_audio_apps() -> AsyncTask<EngineTask<Vec<AudioAppInfo>>> {
    AsyncTask::new(task(|| Ok(platform::list_audio_apps())))
}

/// A browser source's newest frame (BGRA, as Electron paints it). Returns whether the page is
/// on screen anywhere, so the UI can pause painting pages nobody sees.
// --- Soundboard ---------------------------------------------------------------------------------

/// Decoded clips by path (and file time), so pressing a pad again plays instantly.
fn clip_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, (std::time::SystemTime, std::sync::Arc<Vec<f32>>)>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, (std::time::SystemTime, std::sync::Arc<Vec<f32>>)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Play a sound file on the Soundboard strip (volume is linear gain). Resolves once it starts.
#[napi(ts_return_type = "Promise<void>")]
pub fn play_sound(path: String, volume: f64) -> AsyncTask<EngineTask<()>> {
    AsyncTask::new(task(move || {
        let modified = std::fs::metadata(&path).and_then(|m| m.modified()).map_err(|e| format!("Can't open the sound: {e}"))?;
        let cached = clip_cache().lock().unwrap_or_else(|p| p.into_inner()).get(&path).filter(|(t, _)| *t == modified).map(|(_, c)| c.clone());
        let clip = match cached {
            Some(c) => c,
            None => {
                let c = std::sync::Arc::new(media::decode_audio_file(&path, 120.0)?);
                let mut cache = clip_cache().lock().unwrap_or_else(|p| p.into_inner());
                if cache.len() > 64 {
                    cache.clear();
                }
                cache.insert(path.clone(), (modified, c.clone()));
                c
            }
        };
        audio::play_sound(clip, volume.clamp(0.0, 4.0) as f32);
        Ok(())
    }))
}

#[napi]
pub fn stop_sounds() {
    audio::stop_sounds();
}

#[napi]
pub fn sounds_playing() -> u32 {
    audio::sounds_playing() as u32
}

// --- App audio (captured in helper processes) ----------------------------------------------------

/// Samples a strip's helper captured (interleaved 48 kHz stereo f32).
#[napi]
pub fn push_app_audio(id: String, samples: Float32Array) -> bool {
    audio::push_app_audio(&id, &samples)
}

/// A strip's helper status: an error to show on the strip, or null when capturing.
#[napi]
pub fn set_app_audio_error(id: String, error: Option<String>) {
    audio::set_app_audio_error(&id, error);
}

/// The actual Windows per-app capture. Only ever created inside an App Audio helper process
/// (app/app-audio-helper.js): if Windows' audio code faults, only that helper goes down.
#[napi]
pub struct AppCapture {
    buffer: std::sync::Arc<std::sync::Mutex<std::collections::VecDeque<f32>>>,
    error: std::sync::Arc<std::sync::Mutex<Option<String>>>,
    inner: Option<platform::AppAudio>,
}

#[napi]
impl AppCapture {
    #[napi(constructor)]
    pub fn new(exe: String) -> Self {
        let buffer = std::sync::Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new()));
        let error = std::sync::Arc::new(std::sync::Mutex::new(None));
        let inner = match platform::start_app_audio(&exe, buffer.clone(), error.clone()) {
            Ok(a) => Some(a),
            Err(e) => {
                *error.lock().unwrap_or_else(|p| p.into_inner()) = Some(e);
                None
            }
        };
        Self { buffer, error, inner }
    }

    /// Everything captured since the last read.
    #[napi]
    pub fn read(&self) -> Float32Array {
        let samples: Vec<f32> = self.buffer.lock().unwrap_or_else(|p| p.into_inner()).drain(..).collect();
        Float32Array::new(samples)
    }

    #[napi]
    pub fn error(&self) -> Option<String> {
        self.error.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    #[napi]
    pub fn stop(&mut self) {
        self.inner = None;
    }
}

#[napi]
pub fn push_browser_frame(id: String, width: u32, height: u32, data: Buffer) -> bool {
    browser::push_frame(&id, width, height, &data)
}

/// Windows audio endpoint ids (as OBS saves them) → device names ("" if unknown).
#[napi(ts_return_type = "Promise<string[]>")]
pub fn audio_endpoint_names(ids: Vec<String>) -> AsyncTask<EngineTask<Vec<String>>> {
    AsyncTask::new(task(move || Ok(platform::audio_endpoint_names(ids))))
}

#[napi]
pub fn browser_source_ids() -> Vec<String> {
    browser::ids()
}

#[napi]
pub fn list_fonts() -> Vec<String> {
    text::list_fonts()
}

#[napi(ts_return_type = "Promise<CameraInfo[]>")]
pub fn list_cameras() -> AsyncTask<EngineTask<Vec<CameraInfo>>> {
    // Off the JS thread (Media Foundation must never run on Electron's main thread), and on a
    // thread of its own with a time limit, so a camera driver that hangs can't hang Metrr.
    AsyncTask::new(task(|| {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::Builder::new()
            .name("list-cameras".into())
            .spawn(move || {
                let _ = tx.send(platform::list_cameras());
            })
            .map_err(|e| e.to_string())?;
        let cams = rx
            .recv_timeout(std::time::Duration::from_secs(8))
            .map_err(|_| "Listing cameras took too long (a camera driver isn't answering)".to_string())??;
        Ok(cams.into_iter().map(|c| CameraInfo { id: c.id, name: c.name }).collect())
    }))
}

#[napi]
pub fn list_audio_devices() -> AudioDevices {
    let (inputs, outputs) = audio::list_devices();
    let conv = |v: Vec<audio::DeviceInfo>| v.into_iter().map(|d| AudioDevice { name: d.name, is_default: d.is_default }).collect();
    AudioDevices { inputs: conv(inputs), outputs: conv(outputs) }
}

// --- Scenes and audio ----------------------------------------------------------------------------

#[napi(object)]
pub struct RemuxResult {
    pub seconds: f64,
    pub streams: u32,
}

/// Copy a recording into another container without re-encoding (MKV → MP4). Runs off the JS
/// thread; the output's extension picks the container.
#[napi(ts_return_type = "Promise<RemuxResult>")]
pub fn remux(input: String, output: String) -> AsyncTask<EngineTask<RemuxResult>> {
    AsyncTask::new(task(move || remux::remux(&input, &output).map(|r| RemuxResult { seconds: r.seconds, streams: r.streams })))
}

/// Check a custom shader effect's code: null when it compiles, otherwise the error.
#[napi]
pub fn check_shader(code: String) -> Option<String> {
    effects::check_custom(&code)
}

#[napi]
pub fn set_collection(json: String) -> Result<()> {
    let collection: scene::CollectionDesc =
        serde_json::from_str(&json).map_err(|e| err(format!("Invalid scene collection: {e}")))?;
    engine::set_collection(collection).map_err(err)
}

#[napi]
pub fn set_audio(json: String) -> Result<()> {
    let config: audio::AudioConfig = serde_json::from_str(&json).map_err(|e| err(format!("Invalid audio setup: {e}")))?;
    engine::set_audio(config).map_err(err)
}

#[napi]
pub fn get_audio_levels() -> AudioLevels {
    let l = engine::audio_levels();
    let pair = |p: [f32; 2]| vec![f64::from(p[0]), f64::from(p[1])];
    AudioLevels {
        sources: l.sources.into_iter().map(|s| AudioLevel { id: s.id, peak: pair(s.peak), error: s.error, duck_db: f64::from(s.duck_db) }).collect(),
        tracks: l.tracks.into_iter().map(pair).collect(),
        monitor_error: l.monitor_error,
        loudness: l.loudness.into_iter().map(pair).collect(),
    }
}

// --- Commands that wait on the render thread ---------------------------------------------------

pub struct EngineTask<T: Send + 'static> {
    run: Option<Box<dyn FnOnce() -> std::result::Result<T, String> + Send>>,
}

impl<T: Send + ToNapiValue + TypeName + 'static> Task for EngineTask<T> {
    type Output = T;
    type JsValue = T;

    fn compute(&mut self) -> Result<T> {
        let run = self.run.take().ok_or_else(|| err("Task already ran".into()))?;
        run().map_err(err)
    }

    fn resolve(&mut self, _env: Env, output: T) -> Result<T> {
        Ok(output)
    }
}

fn task<T: Send + 'static>(f: impl FnOnce() -> std::result::Result<T, String> + Send + 'static) -> EngineTask<T> {
    EngineTask { run: Some(Box::new(f)) }
}

#[napi(ts_return_type = "Promise<EncoderInfo[]>")]
pub fn list_encoders() -> AsyncTask<EngineTask<Vec<EncoderInfo>>> {
    AsyncTask::new(task(|| {
        Ok(output::list_encoders()
            .into_iter()
            .map(|e| EncoderInfo { id: e.id.into(), name: e.name.into(), codec: e.codec.into(), available: e.available })
            .collect())
    }))
}

/// One GPU that can encode (0.24): `id` ("nvenc:1") goes in an output's `encoder`.
#[napi(object)]
pub struct EncoderDevice {
    pub id: String,
    /// "nvenc", "amf" or "qsv"
    pub kind: String,
    pub name: String,
    /// Windows' name for the adapter, to match `encoderLoad()`.
    pub luid: String,
    /// The codecs it starts: "h264", "hevc", "av1".
    pub codecs: Vec<String>,
}

/// Every GPU encoder on this PC, one per GPU (empty on a Mac: VideoToolbox is the only one).
#[napi(ts_return_type = "Promise<EncoderDevice[]>")]
pub fn list_encoder_devices() -> AsyncTask<EngineTask<Vec<EncoderDevice>>> {
    AsyncTask::new(task(|| {
        Ok(output::list_encoder_devices()
            .into_iter()
            .map(|d| EncoderDevice { id: d.id, kind: d.kind.into(), name: d.name, luid: d.luid, codecs: d.codecs.into_iter().map(String::from).collect() })
            .collect())
    }))
}

#[napi(object)]
pub struct EncoderLoad {
    pub luid: String,
    /// Video encode engine busy, 0–100.
    pub percent: f64,
}

/// How busy each GPU's video encoder is (Windows' "Video Encode" counters, every program's encodes).
/// The first call only starts counting; call about once a second. Empty on a Mac.
#[napi]
pub fn encoder_load() -> Vec<EncoderLoad> {
    gpus::encode_load().into_iter().map(|(luid, percent)| EncoderLoad { luid, percent }).collect()
}

#[napi(ts_return_type = "Promise<void>")]
pub fn start_output(options: OutputOptions) -> AsyncTask<EngineTask<()>> {
    AsyncTask::new(task(move || {
        // Streams are any output with a server URL ("stream", "stream-v", "stream-2", …);
        // replay buffers start with "replay"; everything else is a recording.
        let is_stream = options.id.starts_with("stream");
        let target = match () {
            _ if options.id.starts_with("replay") => output::Target::Replay { seconds: options.replay_seconds.unwrap_or(30).clamp(5, 600) },
            _ if options.id == "virtualcam" => output::Target::VirtualCam,
            _ if is_stream => output::Target::Stream {
                url: options.url.filter(|u| !u.trim().is_empty()).ok_or("No stream server/key set")?,
            },
            _ => output::Target::File {
                path: options.path.ok_or("No file path")?,
                container: match options.container.as_deref() {
                    Some("mkv") => "matroska".into(),
                    _ => "mp4".into(),
                },
            },
        };
        let tracks = options
            .tracks
            .unwrap_or_else(|| vec![0])
            .into_iter()
            .map(|t| t as usize)
            .filter(|t| *t < audio::TRACKS)
            .collect();
        engine::start_output(
            options.id,
            engine::OutputRequest {
                target,
                encoder: options.encoder.unwrap_or_else(|| "auto".into()),
                bitrate_kbps: options.bitrate_kbps.clamp(300, 200_000),
                audio_bitrate_kbps: options.audio_bitrate_kbps.unwrap_or(160).clamp(64, 512),
                tracks,
                stems: options.stems.unwrap_or_default().into_iter().take(32).map(|s| (s.id, s.name)).collect(),
                source: match options.source {
                    Some(json) => Some(serde_json::from_str(&json).map_err(|e| format!("Bad source: {e}"))?),
                    None => None,
                },
                vertical: options.vertical.unwrap_or(false),
                codec: options.codec.unwrap_or_else(|| "h264".into()),
                segment_seconds: options.segment_minutes.unwrap_or(0).min(24 * 60) * 60,
                only_live: options.only_live.unwrap_or(false),
                audio_strip: options.audio_strip.filter(|s| !s.is_empty() && s.len() <= 200),
                audio_strip_name: options.audio_strip_name.map(|n| n.chars().take(80).collect()),
                bearer: options.bearer.unwrap_or_default().trim().chars().take(4096).collect(),
                preset: options.preset.filter(|p| matches!(p.as_str(), "p1" | "p2" | "p3" | "p4" | "p5" | "p6" | "p7")).unwrap_or_default(),
                renditions: if is_stream {
                    options
                        .renditions
                        .unwrap_or_default()
                        .into_iter()
                        .take(8)
                        .map(|r| output::Rendition {
                            canvas: u8::from(r.canvas == 1),
                            width: r.width.clamp(64, 7680),
                            height: r.height.clamp(64, 7680),
                            fps: r.fps.clamp(1, 240),
                            bitrate_kbps: r.bitrate_kbps.clamp(100, 200_000),
                            keyint_sec: r.keyint_sec.unwrap_or(2).min(10),
                            b_frames: r.b_frames.unwrap_or(2).min(4),
                            encoder: r.encoder.unwrap_or_default(),
                            preset: r.preset.unwrap_or_default(),
                            profile: r.profile.unwrap_or_default(),
                        })
                        .collect()
                } else {
                    Vec::new()
                },
            },
        )
    }))
}

#[napi(ts_return_type = "Promise<string | null>")]
pub fn stop_output(id: String) -> AsyncTask<EngineTask<Option<String>>> {
    AsyncTask::new(task(move || engine::stop_output(id)))
}

/// Pause / resume the preview (the window is minimized or hidden: nothing to show it on).
#[napi]
pub fn set_preview_active(active: bool) {
    engine::set_preview_active(active);
}

/// Change a running output's video bitrate (streams: applied live, no reconnect).
#[napi]
pub fn set_output_bitrate(id: String, kbps: u32) -> Result<()> {
    engine::set_bitrate(id, kbps.clamp(300, 200_000)).map_err(err)
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct VstPlugin {
    pub path: String,
    pub name: String,
    pub vendor: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct VstSlotStatus {
    pub id: String,
    pub name: String,
    pub ready: bool,
    pub has_editor: bool,
    pub latency: u32,
    pub error: Option<String>,
    /// Its settings changed in its window since last asked: save its state.
    pub dirty: bool,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct VstParam {
    pub id: u32,
    pub name: String,
    /// 0..1.
    pub value: f64,
    /// As the plugin shows it.
    pub display: String,
    /// 0 continuous; n: n + 1 values.
    pub steps: i32,
}

/// VST3 plugins in the standard folders (and `extra`), found without loading any.
#[napi]
pub fn list_vst_plugins(extra: Option<Vec<String>>) -> Vec<VstPlugin> {
    let mut dirs = vst::folders();
    dirs.extend(extra.unwrap_or_default().into_iter().map(std::path::PathBuf::from));
    vst::scan(&dirs).into_iter().map(|f| VstPlugin { path: f.path, name: f.name, vendor: f.vendor }).collect()
}

/// How each loaded plugin is doing.
#[napi]
pub fn vst_status() -> Vec<VstSlotStatus> {
    vst::status().into_iter().map(|s| VstSlotStatus { id: s.id, name: s.name, ready: s.ready, has_editor: s.has_editor, latency: s.latency, error: s.error, dirty: s.dirty }).collect()
}

/// A plugin's state (base64) to save with the scenes.
#[napi(ts_return_type = "Promise<string>")]
pub fn vst_state(id: String) -> AsyncTask<EngineTask<String>> {
    AsyncTask::new(task(move || vst::state(&id)))
}

/// Open a plugin's own window.
#[napi(ts_return_type = "Promise<void>")]
pub fn vst_open_editor(id: String) -> AsyncTask<EngineTask<()>> {
    AsyncTask::new(task(move || vst::open_editor(&id)))
}

/// A plugin's parameters (for plugins without a window of their own).
#[napi(ts_return_type = "Promise<VstParam[]>")]
pub fn vst_params(id: String) -> AsyncTask<EngineTask<Vec<VstParam>>> {
    AsyncTask::new(task(move || Ok(vst::params(&id)?.into_iter().map(|p| VstParam { id: p.id, name: p.name, value: p.value, display: p.display, steps: p.steps }).collect())))
}

#[napi(ts_return_type = "Promise<void>")]
pub fn vst_set_param(id: String, param: u32, value: f64) -> AsyncTask<EngineTask<()>> {
    AsyncTask::new(task(move || vst::set_param(&id, param, value)))
}

/// The plugin helper's whole run (called by app/vst-helper.js in its own process).
#[napi]
pub fn vst_host_main() -> Result<()> {
    vst::host_main().map_err(err)
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CaptionsOptions {
    pub on: bool,
    /// The mixer strip (audio source id) to listen to.
    pub strip: String,
    /// The speech model's folder.
    pub model_dir: String,
    /// Put them in the stream's video (CEA-608) too.
    pub to_stream: Option<bool>,
    /// Words to show as ***.
    pub hidden: Option<Vec<String>>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CaptionLine {
    pub text: String,
    /// When it started and ended, ms since 1970.
    pub start_ms: f64,
    pub end_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CaptionsState {
    /// The newest lines (the line being heard last).
    pub text: String,
    pub error: Option<String>,
}

/// Live captions (0.23): start, change or stop.
#[napi]
pub fn set_captions(options: CaptionsOptions) {
    engine::set_captions(captions::Config {
        on: options.on,
        strip: options.strip,
        model_dir: options.model_dir,
        to_stream: options.to_stream.unwrap_or(true),
        hidden: options.hidden.unwrap_or_default().into_iter().take(200).collect(),
    });
}

/// Finished caption lines since `since_ms` (ms since 1970), for a recording's .srt.
#[napi]
pub fn caption_lines(since_ms: f64) -> Vec<CaptionLine> {
    captions::lines_since(since_ms).into_iter().map(|l| CaptionLine { text: l.text, start_ms: l.start_ms, end_ms: l.end_ms }).collect()
}

/// What captions show now, and any problem.
#[napi]
pub fn captions_state(lines: u32) -> CaptionsState {
    CaptionsState { text: captions::text(lines.clamp(1, 10) as usize).1, error: captions::error() }
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ClipItem {
    /// A replay buffer's output id ("replay", "replay-iso:0"…).
    pub id: String,
    /// Where to write it (.mp4, or .mkv).
    pub path: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ClipFileResult {
    pub id: String,
    pub path: String,
    /// The render tick of the file's first frame.
    pub first_tick: f64,
    pub frames: f64,
    pub error: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ClipResult {
    /// The moments asked for, as render ticks (the files start a little earlier, on a keyframe).
    pub from_tick: f64,
    pub to_tick: f64,
    pub fps: u32,
    pub files: Vec<ClipFileResult>,
}

/// Save Clip: write the last `seconds` of several replay buffers over the same moments.
#[napi(ts_return_type = "Promise<ClipResult>")]
pub fn save_clip(items: Vec<ClipItem>, seconds: f64) -> AsyncTask<EngineTask<ClipResult>> {
    AsyncTask::new(task(move || {
        let c = engine::save_clip(items.into_iter().map(|i| (i.id, i.path)).collect(), seconds.clamp(1.0, 600.0))?;
        Ok(ClipResult {
            from_tick: c.from_tick as f64,
            to_tick: c.to_tick as f64,
            fps: c.fps,
            files: c.files.into_iter().map(|f| ClipFileResult { id: f.id, path: f.path, first_tick: f.first_tick as f64, frames: f.frames as f64, error: f.error }).collect(),
        })
    }))
}

/// Write the replay buffer (output `id`, e.g. "replay") to an MP4 at `path`; resolves with the path.
#[napi(ts_return_type = "Promise<string>")]
pub fn save_replay(id: String, path: String) -> AsyncTask<EngineTask<String>> {
    AsyncTask::new(task(move || engine::save_replay(id, path)))
}

#[napi(ts_return_type = "Promise<string>")]
pub fn save_screenshot(path: String) -> AsyncTask<EngineTask<String>> {
    AsyncTask::new(task(move || engine::screenshot(path)))
}

#[napi(ts_return_type = "Promise<string | null>")]
pub fn stop_engine() -> AsyncTask<EngineTask<Option<String>>> {
    AsyncTask::new(task(engine::stop))
}

#[napi]
pub fn get_status() -> EngineStatus {
    let s = engine::status();
    EngineStatus {
        running: s.running,
        adapter: s.adapter,
        backend: s.backend,
        canvas_width: s.canvas_width,
        canvas_height: s.canvas_height,
        fps: s.fps,
        render_fps: s.render_fps,
        frame_ms: s.frame_ms,
        lagged_frames: s.lagged_frames as f64,
        outputs: s
            .outputs
            .into_iter()
            .map(|o| OutputStatus {
                id: o.id,
                path: o.path,
                state: o.stats.state,
                encoder: o.stats.encoder,
                kbps: o.stats.kbps,
                frames: o.stats.frames as f64,
                dropped: o.stats.dropped as f64,
                seconds: o.stats.seconds,
                reconnects: o.stats.reconnects,
                error: o.stats.error,
                track_kbps: o.stats.track_kbps,
                device: o.stats.device,
                start_tick: o.start_tick.map(|t| t as f64),
                parts: o.stats.parts,
            })
            .collect(),
        sources: s
            .sources
            .into_iter()
            .map(|x| SourceStatus { id: x.id, width: x.width, height: x.height, error: x.error })
            .collect(),
        last_error: s.last_error,
    }
}

// The preview callback is handed to the render thread, so it must be Send + Sync.
const _: fn() = || {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<PreviewCallback>();
    assert_send_sync::<PreviewFrame>();
};
