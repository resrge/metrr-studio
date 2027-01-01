//! The render thread: owns the GPU, the sources and the recorder, and ticks at the canvas FPS.
//!
//! JS talks to it through commands on a channel; it reports back through a shared status struct
//! and the preview callback.

use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use napi::threadsafe_function::ThreadsafeFunctionCallMode;

use crate::audio::{AudioConfig, FeedDesc, Levels, Mixer};
use crate::motion::Visibility;

/// Multiview shows at most this many scenes.
const MULTIVIEW_MAX: usize = 24;
use crate::compositor::{IsoJob, Compositor, Direction, DrawItem, FrameRequest, TransitionDraw, TransitionKind};
use crate::output::{Nv12Frame, Output, OutputConfig, OutputStats, Target};
use crate::platform;
use crate::scene::{CollectionDesc, KeepCamera, SceneDesc, SourceDesc, Transform, TransitionDesc};
use crate::sources::Source;
use crate::{PreviewCallback, PreviewFrame};

/// Preview frames go to the UI about this often.
const PREVIEW_FPS: f64 = 30.0;

#[derive(Clone, Copy, Debug)]
pub struct Config {
    pub canvas_width: u32,
    pub canvas_height: u32,
    pub fps: u32,
    pub preview_width: u32,
}

#[derive(Clone, Debug, Default)]
pub struct SourceStatus {
    pub id: String,
    pub width: u32,
    pub height: u32,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct OutputStatus {
    /// "record" or "stream".
    pub id: String,
    pub path: Option<String>,
    pub stats: OutputStats,
    /// The render tick of its first frame (to line separate recordings up).
    pub start_tick: Option<u64>,
}

/// What JS asks for; the engine adds the canvas size and frame rate.
#[derive(Clone, Debug)]
pub struct OutputRequest {
    pub target: Target,
    pub encoder: String,
    pub bitrate_kbps: u32,
    pub audio_bitrate_kbps: u32,
    pub tracks: Vec<usize>,
    /// Editable recording: also put each mixer strip on its own audio track: (id, name).
    pub stems: Vec<(String, String)>,
    /// Editable recording: record this one source on its own (no audio) instead of the canvas.
    pub source: Option<SourceDesc>,
    /// Stream / record the vertical canvas.
    pub vertical: bool,
    /// Recordings: "h264", "hevc" or "av1".
    pub codec: String,
    /// Recordings: a new file every this many seconds (0 = one file).
    pub segment_seconds: u32,
    /// Enhanced Broadcasting: the video tracks (from the main and/or vertical canvas). Empty: one.
    pub renditions: Vec<crate::output::Rendition>,
    /// NVENC preset for the program / vertical output ("" = default); sources on their own use p2.
    pub preset: String,
    /// A source on its own: only record while it's on the program (its scene is live).
    pub only_live: bool,
    /// A source on its own: the mixer strip whose sound goes in its file (kept while muted).
    pub audio_strip: Option<String>,
    /// That strip's name, for the file's audio track.
    pub audio_strip_name: Option<String>,
    /// WHIP streams (0.24): the server's bearer token.
    pub bearer: String,
}

/// Smallest "biggest size" a source is recorded at on its own (it keeps its shape; a bigger
/// canvas raises it to the canvas size).
const ISO_MAX: (u32, u32) = (1920, 1080);

#[derive(Clone, Debug, Default)]
pub struct Status {
    pub running: bool,
    pub adapter: String,
    pub backend: String,
    pub canvas_width: u32,
    pub canvas_height: u32,
    pub fps: u32,
    pub render_fps: f64,
    /// Average GPU+CPU time per frame in milliseconds.
    pub frame_ms: f64,
    /// Frames the render loop couldn't make on time.
    pub lagged_frames: u64,
    pub outputs: Vec<OutputStatus>,
    pub sources: Vec<SourceStatus>,
    pub last_error: Option<String>,
}

type Reply<T> = Sender<Result<T, String>>;

enum Command {
    SetCollection(CollectionDesc),
    StartOutput { id: String, request: OutputRequest, reply: Reply<()> },
    StopOutput { id: String, reply: Reply<Option<String>> },
    SaveReplay { id: String, path: String, reply: Reply<String> },
    SaveClip { items: Vec<(String, String)>, seconds: f64, reply: Reply<ClipSaved> },
    SetBitrate { id: String, kbps: u32 },
    Screenshot { path: String, reply: Reply<String> },
    /// The window is minimized / hidden: skip the preview (render, readback and copy) until shown.
    SetPreviewActive(bool),
    SetCaptions(crate::captions::Config),
    Shutdown { reply: Reply<Option<String>> },
}

struct Handle {
    tx: Sender<Command>,
    status: Arc<Mutex<Status>>,
    mixer: Arc<Mixer>,
    thread: Option<JoinHandle<()>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn engine() -> &'static Mutex<Option<Handle>> {
    static ENGINE: OnceLock<Mutex<Option<Handle>>> = OnceLock::new();
    ENGINE.get_or_init(|| Mutex::new(None))
}

// ---------------------------------------------------------------------------------------------
// Public API (blocking; lib.rs runs these off the JS thread where they may wait)
// ---------------------------------------------------------------------------------------------

pub fn start(config: Config, on_preview: PreviewCallback) -> Result<(String, String), String> {
    let mut guard = lock(engine());
    if guard.is_some() {
        return Err("The engine is already running".into());
    }

    let status = Arc::new(Mutex::new(Status::default()));
    let (tx, rx) = mpsc::channel();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(String, String), String>>();
    let mixer = Arc::new(Mixer::start());

    let thread_status = status.clone();
    let thread_mixer = mixer.clone();
    let thread = std::thread::Builder::new()
        .name("render".into())
        .spawn(move || render_thread(config, on_preview, rx, thread_status, thread_mixer, ready_tx))
        .map_err(|e| format!("Couldn't start the render thread: {e}"))?;

    match ready_rx.recv() {
        Ok(Ok(info)) => {
            *guard = Some(Handle { tx, status, mixer, thread: Some(thread) });
            Ok(info)
        }
        Ok(Err(e)) => {
            let _ = thread.join();
            Err(e)
        }
        Err(_) => {
            let _ = thread.join();
            Err("The render thread stopped during start-up".into())
        }
    }
}

fn send<T>(make: impl FnOnce(Reply<T>) -> Command) -> Result<T, String> {
    let tx = {
        let guard = lock(engine());
        let Some(handle) = guard.as_ref() else {
            return Err("The engine isn't running".into());
        };
        handle.tx.clone()
    };
    let (reply_tx, reply_rx) = mpsc::channel();
    tx.send(make(reply_tx)).map_err(|_| "The engine stopped".to_string())?;
    reply_rx.recv().map_err(|_| "The engine stopped".to_string())?
}

pub fn set_collection(collection: CollectionDesc) -> Result<(), String> {
    let guard = lock(engine());
    let Some(handle) = guard.as_ref() else {
        return Err("The engine isn't running".into());
    };
    handle.tx.send(Command::SetCollection(collection)).map_err(|_| "The engine stopped".to_string())
}

pub fn set_audio(config: AudioConfig) -> Result<(), String> {
    let guard = lock(engine());
    let Some(handle) = guard.as_ref() else {
        return Err("The engine isn't running".into());
    };
    handle.mixer.configure(config);
    Ok(())
}

pub fn audio_levels() -> Levels {
    lock(engine()).as_ref().map(|h| h.mixer.levels()).unwrap_or_default()
}

pub fn start_output(id: String, request: OutputRequest) -> Result<(), String> {
    send(|reply| Command::StartOutput { id, request, reply })
}

/// Stop an output; for recordings, resolves to the file path once it's finished.
pub fn stop_output(id: String) -> Result<Option<String>, String> {
    send(|reply| Command::StopOutput { id, reply })
}

pub fn set_bitrate(id: String, kbps: u32) -> Result<(), String> {
    let guard = lock(engine());
    let Some(handle) = guard.as_ref() else {
        return Err("The engine isn't running".into());
    };
    handle.tx.send(Command::SetBitrate { id, kbps }).map_err(|_| "The engine stopped".to_string())
}

/// Drop sources on a background thread (their capture threads may take a while to stop).
fn retire(sources: Vec<Source>) {
    let spawned = std::thread::Builder::new().name("source-stop".into()).spawn(move || drop(sources));
    if let Err(e) = spawned {
        // No thread to spare: drop them here rather than leak devices.
        eprintln!("source-stop thread failed: {e}");
    }
}

/// Live captions on / off / changed (0.23).
pub fn set_captions(config: crate::captions::Config) {
    if let Some(handle) = lock(engine()).as_ref() {
        let _ = handle.tx.send(Command::SetCaptions(config));
    }
}

pub fn set_preview_active(active: bool) {
    if let Some(handle) = lock(engine()).as_ref() {
        let _ = handle.tx.send(Command::SetPreviewActive(active));
    }
}

pub fn screenshot(path: String) -> Result<String, String> {
    send(|reply| Command::Screenshot { path, reply })
}

/// Write the replay buffer `id` to `path` (an MP4).
pub fn save_replay(id: String, path: String) -> Result<String, String> {
    send(|reply| Command::SaveReplay { id, path, reply })
}

/// One file of a saved clip.
#[derive(Clone, Debug, Default)]
pub struct ClipFile {
    pub id: String,
    pub path: String,
    pub first_tick: u64,
    pub frames: u64,
    pub error: Option<String>,
}

/// Save Clip: every replay buffer written over the same render ticks.
#[derive(Clone, Debug, Default)]
pub struct ClipSaved {
    pub from_tick: u64,
    pub to_tick: u64,
    pub fps: u32,
    pub files: Vec<ClipFile>,
}

/// Save Clip: write the last `seconds` of each replay buffer (output id, path) over the same
/// moments, so the program and the separate sources line up.
pub fn save_clip(items: Vec<(String, String)>, seconds: f64) -> Result<ClipSaved, String> {
    send(|reply| Command::SaveClip { items, seconds, reply })
}

pub fn stop() -> Result<Option<String>, String> {
    let Some(mut handle) = lock(engine()).take() else {
        return Ok(None);
    };
    let (reply_tx, reply_rx) = mpsc::channel();
    let result = match handle.tx.send(Command::Shutdown { reply: reply_tx }) {
        Ok(()) => reply_rx.recv().unwrap_or(Ok(None)),
        Err(_) => Ok(None),
    };
    if let Some(thread) = handle.thread.take() {
        let _ = thread.join();
    }
    result
}

pub fn status() -> Status {
    match lock(engine()).as_ref() {
        Some(handle) => lock(&handle.status).clone(),
        None => Status::default(),
    }
}

// ---------------------------------------------------------------------------------------------
// Render thread
// ---------------------------------------------------------------------------------------------

struct Running {
    output: Output,
    path: Option<String>,
    /// A source recorded on its own: (source key, width, height).
    iso: Option<(String, u32, u32)>,
    start_tick: Option<u64>,
    /// Fed from the vertical canvas.
    vertical: bool,
    /// Enhanced Broadcasting with Dual Format: fed from both canvases.
    dual: bool,
    /// A source on its own that's only recorded while it's on the program.
    only_live: bool,
    /// A live stream (main or a multistream destination).
    is_stream: bool,
}

/// A scene switch in progress.
struct ActiveTransition {
    from: String,
    to: String,
    desc: TransitionDesc,
    started: Instant,
    /// Stinger video (a fresh player per transition so it starts from the top).
    stinger: Option<Source>,
}

impl ActiveTransition {
    fn kind(&self) -> TransitionKind {
        let dir = match self.desc.direction.as_str() {
            "right" => Direction::Right,
            "up" => Direction::Up,
            "down" => Direction::Down,
            _ => Direction::Left,
        };
        match self.desc.kind.as_str() {
            "slide" => TransitionKind::Slide(dir),
            "swipe" => TransitionKind::Swipe(dir),
            "stinger" | "scene" => TransitionKind::Stinger,
            "zoom" => TransitionKind::Zoom,
            "iris" => TransitionKind::Iris,
            "glitch" => TransitionKind::Glitch,
            _ => TransitionKind::Fade,
        }
    }

    fn duration(&self) -> Duration {
        let stinger_ms = self.stinger.as_ref().and_then(|s| s.player()).map_or(0, |p| p.duration_ms());
        let ms = if self.kind() == TransitionKind::Stinger && stinger_ms > 0 { stinger_ms } else { u64::from(self.desc.duration_ms) };
        Duration::from_millis(ms.clamp(50, 20_000))
    }

    fn done(&self) -> bool {
        let elapsed = self.started.elapsed();
        if self.desc.kind == "stinger" {
            // Finish when the video ends (or after its length, whichever comes first).
            let finished = self.stinger.as_ref().and_then(|s| s.player()).is_some_and(|p| p.finished());
            return finished || elapsed >= self.duration() + Duration::from_millis(250);
        }
        elapsed >= self.duration()
    }
}

/// Every visible item of a scene that has a texture, ready to draw (plus items still playing
/// their hide animation, and items mid show-animation where they are in it).
/// `layout`: Some(main canvas size) draws for the vertical canvas instead (items in their
/// vertical place, or the main layout scaled to the width and centred).
fn draw_list<'a>(
    scene: Option<&'a SceneDesc>,
    sources: &'a HashMap<String, Source>,
    vis: &Visibility,
    now: Instant,
    canvas: (f32, f32),
    layout: Option<(f32, f32)>,
) -> Vec<DrawItem<'a>> {
    let Some(scene) = scene else { return Vec::new() };
    scene
        .items
        .iter()
        .filter_map(|it| {
            let anim = vis.state(&scene.id, it, now)?;
            let transform = match layout {
                None if it.main_hidden => return None,
                None => it.transform,
                Some(main) => match &it.vertical {
                    Some(v) if !v.visible => return None,
                    Some(v) => v.transform,
                    None => fit_width(&it.transform, main, canvas),
                },
            };
            let src = sources.get(&it.source.key())?;
            let texture = src.texture.as_ref()?;
            // A mask effect can use another item's picture (that item is usually hidden).
            let mask = it.effects.iter().find(|e| e.enabled && e.kind == "mask" && !e.mask.is_empty()).and_then(|e| {
                let other = scene.items.iter().find(|o| o.id == e.mask)?;
                sources.get(&other.source.key())?.texture.as_ref()
            });
            let mut item = DrawItem {
                texture,
                source_width: src.width as f32,
                source_height: src.height as f32,
                transform,
                opaque: src.opaque(),
                premultiplied: matches!(src.desc, SourceDesc::Browser { .. }),
                alpha: 1.0,
                effects: &it.effects,
                mask,
                radius: it.corner_radius,
            };
            if let Some((kind, p, entering)) = anim {
                crate::motion::apply(&mut item, kind, p, entering, canvas);
            }
            Some(item)
        })
        .collect()
}

/// Preview width for the vertical canvas: about as tall as the main preview.
fn vertical_preview_width(main_preview_width: u32, main: (u32, u32), vertical: (u32, u32)) -> u32 {
    let main_h = main_preview_width as f32 * main.1 as f32 / main.0.max(1) as f32;
    ((main_h * vertical.0 as f32 / vertical.1.max(1) as f32).round() as u32).clamp(90, 1080) & !1
}

/// The main layout scaled to the vertical canvas's width and centred top to bottom.
fn fit_width(t: &Transform, main: (f32, f32), vertical: (f32, f32)) -> Transform {
    let s = vertical.0 / main.0.max(1.0);
    let dy = (vertical.1 - main.1 * s) / 2.0;
    Transform { x: t.x * s, y: t.y * s + dy, scale_x: t.scale_x * s, scale_y: t.scale_y * s, ..*t }
}

/// One canvas's frame: the scene to draw and the transition (if any) on top of it.
#[allow(clippy::too_many_arguments)]
fn scene_frame<'a>(
    scenes: [Option<&'a SceneDesc>; 3],
    transition: Option<&'a ActiveTransition>,
    sources: &'a HashMap<String, Source>,
    vis: &Visibility,
    now: Instant,
    canvas: (f32, f32),
    layout: Option<(f32, f32)>,
) -> (Vec<DrawItem<'a>>, Option<TransitionDraw<'a>>) {
    let [to_scene, from_scene, overlay_scene] = scenes;
    let mut draw = draw_list(to_scene, sources, vis, now, canvas, layout);
    let Some(t) = transition else { return (draw, None) };
    let elapsed = now.saturating_duration_since(t.started);
    let progress = (elapsed.as_secs_f32() / t.duration().as_secs_f32()).clamp(0.0, 1.0);
    let from = draw_list(from_scene, sources, vis, now, canvas, layout);
    if t.desc.kind == "move" {
        // Drawn as one scene: shared items glide, the rest cross-fade.
        let from_keys = draw_keys(from_scene, sources, vis, now, layout.is_some());
        let to_keys = draw_keys(to_scene, sources, vis, now, layout.is_some());
        draw = crate::motion::move_frame(&from, &draw, &from_keys, &to_keys, progress);
        return (draw, None);
    }
    let overlay = match (overlay_scene, &t.stinger) {
        (Some(scene), _) => draw_list(Some(scene), sources, vis, now, canvas, layout),
        (None, Some(st)) => st
            .texture
            .as_ref()
            .map(|texture| {
                // The stinger covers the whole canvas (cropped to fill on a different shape).
                let (sw, sh) = (st.width.max(1) as f32, st.height.max(1) as f32);
                let s = (canvas.0 / sw).max(canvas.1 / sh);
                let transform = Transform { x: (canvas.0 - sw * s) / 2.0, y: (canvas.1 - sh * s) / 2.0, scale_x: s, scale_y: s, ..Default::default() };
                DrawItem { texture, source_width: sw, source_height: sh, transform, opaque: false, premultiplied: false, alpha: 1.0, effects: &[], mask: None, radius: 0.0 }
            })
            .into_iter()
            .collect(),
        _ => Vec::new(),
    };
    let draw_t = TransitionDraw {
        from,
        kind: t.kind(),
        progress,
        show_to: elapsed >= Duration::from_millis(u64::from(t.desc.stinger_point_ms)),
        overlay,
    };
    (draw, Some(draw_t))
}

/// Source keys of the items `draw_list` returns, in the same order (Move matches on these).
fn draw_keys(scene: Option<&SceneDesc>, sources: &HashMap<String, Source>, vis: &Visibility, now: Instant, vertical: bool) -> Vec<String> {
    let Some(scene) = scene else { return Vec::new() };
    scene
        .items
        .iter()
        .filter(|it| vis.state(&scene.id, it, now).is_some())
        .filter(|it| if vertical { it.vertical.is_none_or(|v| v.visible) } else { !it.main_hidden })
        .map(|it| it.source.key())
        .filter(|k| sources.get(k).is_some_and(|s| s.texture.is_some()))
        .collect()
}

/// The size a source is recorded at on its own (its shape, fitted inside the canvas size or
/// 1080p, whichever is bigger; even numbers), or None while it isn't running.
fn iso_size(sources: &HashMap<String, Source>, desc: &SourceDesc, canvas_width: u32, canvas_height: u32) -> Option<(String, u32, u32)> {
    let key = desc.key();
    let (w, h) = sources.get(&key).filter(|s| s.texture.is_some() && s.width > 0 && s.height > 0).map(|s| (s.width, s.height))?;
    let (mw, mh) = (canvas_width.max(ISO_MAX.0), canvas_height.max(ISO_MAX.1));
    let scale = (mw as f32 / w as f32).min(mh as f32 / h as f32).min(1.0);
    let even = |v: f32| ((v.round() as u32).max(16)) & !1;
    Some((key, even(w as f32 * scale), even(h as f32 * scale)))
}

/// Start an output: the canvas (stream / recording), or one source on its own (`iso`).
fn open_output(id: &str, request: OutputRequest, path: Option<String>, iso: Option<(String, u32, u32)>, canvas: (u32, u32, u32), vertical_size: (u32, u32), mixer: &Mixer) -> Running {
    let (canvas_width, canvas_height, fps) = canvas;
    let vertical = request.vertical && iso.is_none();
    let (width, height) = iso.as_ref().map_or((canvas_width, canvas_height), |(_, w, h)| (*w, *h));
    let config = OutputConfig {
        target: request.target,
        width,
        height,
        fps,
        encoder: request.encoder,
        // A source on its own (editable recording) is raw material for editing: its bitrate follows
        // its size (a 720p webcam needs far less than the 1440p program), at least 4 Mbps.
        bitrate_kbps: if iso.is_some() {
            let share = f64::from(width * height) / f64::from((canvas_width * canvas_height).max(1));
            ((f64::from(request.bitrate_kbps) * share).round() as u32).clamp(4000, request.bitrate_kbps.max(4000))
        } else {
            request.bitrate_kbps
        },
        audio_bitrate_kbps: request.audio_bitrate_kbps,
        tracks: if iso.is_some() { Vec::new() } else { request.tracks },
        // A source on its own: just its own sound, if it has some (one strip, kept while muted).
        stems: match (&iso, &request.audio_strip) {
            (Some(_), Some(strip)) => vec![(format!("{strip}{}", crate::audio::UNMUTED), request.audio_strip_name.clone().unwrap_or_else(|| strip.clone()))],
            (Some(_), None) => Vec::new(),
            (None, _) => request.stems,
        },
        codec: request.codec,
        segment_seconds: request.segment_seconds,
        renditions: if iso.is_some() || vertical { Vec::new() } else { request.renditions.clone() },
        vertical_size,
        keyint_sec: 0,
        // Sources on their own: NVENC's fast preset and no B-frames. Several of them run next to
        // the stream and the recording on one GPU encoder, and the program is what viewers see.
        b_frames: iso.as_ref().map(|_| 0),
        preset: if iso.is_some() { "p2".into() } else { request.preset.clone() },
        profile: String::new(),
        bearer: request.bearer.clone(),
    };
    let (audio_tx, audio_rx) = mpsc::channel();
    let stems_rx = if config.stems.is_empty() {
        mixer.add_sink(id, audio_tx);
        None
    } else {
        let (stem_tx, stem_rx) = mpsc::channel();
        mixer.add_sink_with_stems(id, audio_tx, stem_tx);
        Some(stem_rx)
    };
    let dual = config.renditions.iter().any(|r| r.canvas == 1);
    let only_live = request.only_live && iso.is_some();
    let is_stream = config.is_stream();
    Running { output: Output::start(config, audio_rx, stems_rx), path, iso, start_tick: None, vertical, dual, only_live, is_stream }
}

/// Stop an output off the render thread (finishing a file can take a moment).
fn stop_in_background(id: String, running: Running, mixer: &Mixer, reply: Option<Reply<Option<String>>>) {
    mixer.remove_sink(&id);
    std::thread::spawn(move || {
        let result = running.output.stop().map(|()| running.path);
        if let Some(reply) = reply {
            let _ = reply.send(result);
        }
    });
}

fn render_thread(
    config: Config,
    on_preview: PreviewCallback,
    rx: Receiver<Command>,
    status: Arc<Mutex<Status>>,
    mixer: Arc<Mixer>,
    ready: Sender<Result<(String, String), String>>,
) {
    platform::init_thread();

    let canvas_width = config.canvas_width.clamp(64, 7680) & !1;
    let canvas_height = config.canvas_height.clamp(64, 4320) & !1;
    let fps = config.fps.clamp(10, 240);

    let mut compositor = match Compositor::new(canvas_width, canvas_height, config.preview_width) {
        Ok(c) => c,
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    {
        let mut s = lock(&status);
        s.running = true;
        s.adapter = compositor.adapter_name.clone();
        s.backend = compositor.backend.clone();
        s.canvas_width = canvas_width;
        s.canvas_height = canvas_height;
        s.fps = fps;
    }
    let _ = ready.send(Ok((compositor.adapter_name.clone(), compositor.backend.clone())));

    let interval = Duration::from_secs_f64(1.0 / f64::from(fps));
    let preview_every = (f64::from(fps) / PREVIEW_FPS).round().max(1.0) as u64;
    let mut multiview_ids: Vec<String> = Vec::new(); // the scenes in the multiview picture being read back
    let mut preview_active = true;

    let mut collection = CollectionDesc::default();
    // Running sources, keyed by their settings so identical sources in different scenes share
    // one capture (switching scenes doesn't restart a display or camera).
    let mut sources: HashMap<String, Source> = HashMap::new();

    let mut outputs: HashMap<String, Running> = HashMap::new();
    // Sources to record on their own once they start: (output id, request, file).
    let mut waiting_isos: Vec<(String, OutputRequest, Option<String>)> = Vec::new();
    let mut live_id: Option<String> = None;
    let mut transition: Option<ActiveTransition> = None;
    let mut visibility = Visibility::default();
    // The vertical canvas, while it's on or something streams / records it.
    let mut vertical: Option<Compositor> = None;
    let mut feed_signature = String::new();
    // Media sound fading out after its scene went away: (feed at full volume, fade start, length).
    let mut fading: Vec<(FeedDesc, Instant, Duration)> = Vec::new();
    let mut last_feeds: Vec<FeedDesc> = Vec::new();
    let mut ended: Vec<OutputStatus> = Vec::new();
    let mut screenshots: Vec<(String, Reply<String>)> = Vec::new();

    let mut tick: u64 = 0;
    let mut next = Instant::now();
    let mut lagged: u64 = 0;
    let mut stat_frames = 0u32;
    let mut stat_busy = Duration::ZERO;
    let mut stat_since = Instant::now();
    let mut last_error: Option<String> = None;
    let mut seg_error_told = false;
    let mut captions = crate::captions::Runner::new();
    let (mut captions_strip, mut captions_model) = (String::new(), String::new());

    'frames: loop {
        // --- Commands -------------------------------------------------------------------------
        while let Ok(cmd) = rx.try_recv() {
            match cmd {
                Command::SetCollection(c) => {
                    collection = c;
                    visibility.forget_except(&collection.scenes);
                }
                Command::StartOutput { id, request, reply } => {
                    if outputs.contains_key(&id) {
                        let _ = reply.send(Err("Already running".into()));
                        continue;
                    }
                    let path = match &request.target {
                        Target::File { path, .. } => {
                            if let Some(parent) = std::path::Path::new(path).parent() {
                                let _ = std::fs::create_dir_all(parent);
                            }
                            Some(path.clone())
                        }
                        Target::Stream { .. } | Target::Replay { .. } | Target::VirtualCam => None,
                    };
                    // A source on its own that isn't running yet (its scene isn't up, or it turns off
                    // when hidden): it starts recording the moment the source starts.
                    if let Some(desc) = &request.source {
                        let (cw, ch) = if matches!(request.target, Target::Replay { .. }) { (0, 0) } else { (canvas_width, canvas_height) };
                        if iso_size(&sources, desc, cw, ch).is_none() {
                            waiting_isos.push((id, request, path));
                            let _ = reply.send(Ok(()));
                            continue;
                        }
                    }
                    // In the replay buffer a source on its own is at most 1080p (it keeps minutes of it).
                    let (cw, ch) = if matches!(request.target, Target::Replay { .. }) { (0, 0) } else { (canvas_width, canvas_height) };
                    let iso = request.source.as_ref().and_then(|d| iso_size(&sources, d, cw, ch));
                    ended.retain(|o| o.id != id);
                    // Dual Format needs the vertical canvas drawn too.
                    let dual = iso.is_none() && !request.vertical && request.renditions.iter().any(|r| r.canvas == 1);
                    let vsize = if dual {
                        let v = vertical.get_or_insert_with(|| {
                            let size = collection.vertical.size();
                            compositor.sibling(size.0, size.1, vertical_preview_width(config.preview_width, (canvas_width, canvas_height), size))
                        });
                        (v.canvas_width, v.canvas_height)
                    } else {
                        (0, 0)
                    };
                    let size = if request.vertical && iso.is_none() {
                        let v = vertical.get_or_insert_with(|| {
                            let size = collection.vertical.size();
                            compositor.sibling(size.0, size.1, vertical_preview_width(config.preview_width, (canvas_width, canvas_height), size))
                        });
                        (v.canvas_width, v.canvas_height)
                    } else {
                        (canvas_width, canvas_height)
                    };
                    let running = open_output(&id, request, path, iso, (size.0, size.1, fps), vsize, &mixer);
                    outputs.insert(id, running);
                    let _ = reply.send(Ok(()));
                }
                Command::StopOutput { id, reply } => match outputs.remove(&id) {
                    Some(r) => stop_in_background(id, r, &mixer, Some(reply)),
                    None => {
                        // Never started (its source never ran): nothing was written.
                        waiting_isos.retain(|(w, _, _)| *w != id);
                        let _ = reply.send(Ok(None));
                    }
                },
                Command::SetBitrate { id, kbps } => {
                    if let Some(r) = outputs.get(&id) {
                        r.output.set_bitrate(kbps);
                    }
                }
                Command::Screenshot { path, reply } => screenshots.push((path, reply)),
                Command::SaveReplay { id, path, reply } => match outputs.get(&id) {
                    // The output thread writes the file and answers; the render loop carries on.
                    Some(r) => r.output.save_replay(path, reply),
                    None => {
                        let _ = reply.send(Err("The replay buffer isn't running".into()));
                    }
                },
                Command::SaveClip { items, seconds, reply } => {
                    // The newest frame the outputs have is the previous tick's (readback is pipelined).
                    let to = tick.saturating_sub(1);
                    let from = to.saturating_sub((seconds.max(0.0) * f64::from(fps)).round() as u64);
                    let mut waits = Vec::new();
                    for (id, path) in items {
                        let (tx, rx) = mpsc::channel();
                        match outputs.get(&id) {
                            Some(r) => r.output.save_window(path.clone(), crate::output::ReplayWindow::Ticks(from, to), tx),
                            None => {
                                let _ = tx.send(Err("isn't running".into()));
                            }
                        }
                        waits.push((id, path, rx));
                    }
                    // The output threads write the files; the render loop carries on.
                    std::thread::spawn(move || {
                        let files = waits
                            .into_iter()
                            .map(|(id, path, rx)| match rx.recv_timeout(Duration::from_secs(180)) {
                                Ok(Ok(f)) => ClipFile { id, path: f.path, first_tick: f.first_tick, frames: f.frames, error: None },
                                Ok(Err(e)) => ClipFile { id, path, error: Some(e), ..Default::default() },
                                Err(_) => ClipFile { id, path, error: Some("Saving took too long".into()), ..Default::default() },
                            })
                            .collect();
                        let _ = reply.send(Ok(ClipSaved { from_tick: from, to_tick: to, fps, files }));
                    });
                }
                Command::SetPreviewActive(on) => preview_active = on,
                Command::SetCaptions(cfg) => {
                    // A (re)start gets its own subscription to the strips' audio.
                    let starts = cfg.on && (!captions.running() || cfg.strip != captions_strip || cfg.model_dir != captions_model);
                    if starts || !cfg.on {
                        mixer.remove_sink("captions");
                    }
                    let audio = if starts {
                        let (tx, rx) = mpsc::channel();
                        let (stx, srx) = mpsc::channel();
                        mixer.add_sink_with_stems("captions", tx, stx);
                        Some((rx, srx))
                    } else {
                        None
                    };
                    captions_strip = cfg.strip.clone();
                    captions_model = cfg.model_dir.clone();
                    captions.set(cfg, audio);
                }
                Command::Shutdown { reply } => {
                    // Finish every output properly (an unfinished MP4 won't play).
                    let mut result = Ok(None);
                    for (id, r) in outputs.drain() {
                        mixer.remove_sink(&id);
                        let path = r.path.clone();
                        match r.output.stop() {
                            Ok(()) if path.is_some() => result = Ok(path),
                            Ok(()) => {}
                            Err(e) => result = Err(e),
                        }
                    }
                    let _ = reply.send(result);
                    break 'frames;
                }
            }
        }

        let frame_start = Instant::now();

        // --- Scene switching / transitions -------------------------------------------------------
        let target = collection.current_scene().map(|s| s.id.clone());
        if live_id.is_none() {
            live_id = target.clone(); // first scene: no transition
        }
        if let Some(target) = target {
            let heading_to = transition.as_ref().map_or(live_id.as_deref(), |t| Some(t.to.as_str()));
            if heading_to != Some(target.as_str()) {
                let desc = collection
                    .scenes
                    .iter()
                    .find(|s| s.id == target)
                    .and_then(|s| s.transition.clone())
                    .unwrap_or_else(|| collection.transition.clone());
                // Switching again mid-transition continues from where it was heading.
                let from = transition.take().map(|t| t.to).or_else(|| live_id.clone()).unwrap_or_default();
                let mut desc = desc;
                if desc.kind == "scene" && (desc.scene.is_empty() || !collection.scenes.iter().any(|s| s.id == desc.scene)) {
                    desc.kind = "fade".into(); // the transition scene was deleted
                }
                let stinger_ok = desc.kind == "stinger" && !desc.stinger_path.is_empty();
                if desc.kind == "cut" || (desc.kind == "stinger" && !stinger_ok) || (desc.kind != "stinger" && desc.duration_ms == 0) {
                    live_id = Some(target);
                } else {
                    let stinger = stinger_ok.then(|| {
                        Source::new(SourceDesc::Media { paths: vec![desc.stinger_path.clone()], looping: false, restart_on_show: false })
                    });
                    // Timed on the frame clock (this tick), so progress moves the same amount every
                    // frame however long a frame took to draw.
                    transition = Some(ActiveTransition { from, to: target, desc, started: next, stinger });
                }
            }
        }
        if transition.as_ref().is_some_and(|t| t.done()) {
            live_id = transition.take().map(|t| t.to);
        }

        let scene_by_id = |id: &str| collection.scenes.iter().find(|s| s.id == id);
        let to_scene = transition.as_ref().map_or(live_id.as_deref(), |t| Some(t.to.as_str())).and_then(scene_by_id);
        let from_scene = transition.as_ref().and_then(|t| scene_by_id(&t.from));
        let studio_scene = (!collection.studio.is_empty()).then(|| scene_by_id(&collection.studio)).flatten();
        // Scene as transition: that scene plays on top for the length of the transition.
        let overlay_scene = transition.as_ref().filter(|t| t.desc.kind == "scene").and_then(|t| scene_by_id(&t.desc.scene));
        for scene in [to_scene, from_scene, studio_scene, overlay_scene].into_iter().flatten() {
            visibility.update(scene, next);
        }

        // --- Sources ------------------------------------------------------------------------------
        // Everything any scene uses stays running, except cameras set to turn off when hidden.
        // During a transition both scenes count as visible.
        // Sources are matched by key, so a camera kept on and a scene's camera share one capture.
        let shown = |desc: &SourceDesc| {
            let key = desc.key();
            [to_scene, from_scene, studio_scene, overlay_scene].iter().flatten().any(|s| s.items.iter().any(|it| it.visible && it.source.key() == key))
        };
        // On the program (what goes out): the live scene, both scenes during a transition, and a
        // scene played as a transition. Not Studio Mode's preview.
        let on_program: std::collections::HashSet<String> = [to_scene, from_scene, overlay_scene]
            .iter()
            .flatten()
            .flat_map(|s| s.items.iter().filter(|it| it.visible).map(|it| it.source.key()))
            .collect();
        let kept: Vec<SourceDesc> = collection.keep_cameras.iter().filter(|k| !k.device.is_empty()).map(KeepCamera::desc).collect();
        let kept_device = |dev: &str| collection.keep_cameras.iter().any(|k| k.device == dev);
        let mut wanted: HashMap<String, &SourceDesc> = HashMap::new();
        for scene in &collection.scenes {
            for item in &scene.items {
                let keep = match &item.source {
                    SourceDesc::Camera { device, deactivate_when_hidden: true, .. } => kept_device(device) || shown(&item.source),
                    _ => true,
                };
                if keep {
                    wanted.entry(item.source.key()).or_insert(&item.source);
                }
            }
        }
        // A kept camera nothing else is using yet. (If a scene uses the same camera with other
        // settings, that one runs instead: never open one device twice.)
        for desc in &kept {
            let SourceDesc::Camera { device, .. } = desc else { continue };
            let in_use = wanted.values().any(|d| matches!(d, SourceDesc::Camera { device: d2, .. } if d2 == device));
            if !in_use {
                wanted.insert(desc.key(), desc);
            }
        }
        // Sources no longer used are shut down off the render thread: stopping a camera or a
        // capture card can take its driver a couple of seconds, and the stream must not freeze
        // while it does (that froze the picture for ~2 s on scene switches).
        let gone: Vec<String> = sources.keys().filter(|k| !wanted.contains_key(*k)).cloned().collect();
        if !gone.is_empty() {
            let dropped: Vec<Source> = gone.iter().filter_map(|k| sources.remove(k)).collect();
            retire(dropped);
        }
        for (key, desc) in &wanted {
            if !sources.contains_key(key) {
                sources.insert(key.clone(), Source::new((*desc).clone()));
            }
        }
        for src in sources.values_mut() {
            // Media still fading out keeps playing until it's silent.
            let fading_out = fading.iter().any(|(f, _, _)| f.source == src.desc.key());
            src.set_active(shown(&src.desc) || fading_out);
            src.update(&compositor);
        }
        if let Some(st) = transition.as_mut().and_then(|t| t.stinger.as_mut()) {
            st.update(&compositor);
        }

        // --- Media audio into the mixer (only while visible) ---------------------------------------
        let mut feeds: Vec<FeedDesc> = Vec::new();
        for scene in [to_scene, from_scene, overlay_scene].into_iter().flatten() {
            for it in scene.items.iter().filter(|it| it.visible) {
                let key = it.source.key();
                if feeds.iter().any(|f| f.source == key) {
                    continue;
                }
                if let Some(buffer) = sources.get(&key).and_then(|s| s.feed()) {
                    // Reported to the UI by item id so its mixer strip can show the meter.
                    feeds.push(FeedDesc { id: it.id.clone(), source: key, buffer, volume: it.audio.volume, muted: it.audio.muted, tracks: it.audio.tracks, monitor: it.audio.monitor });
                }
            }
        }
        // Sound that just left (its scene went away, or it was hidden) fades out instead of
        // cutting off: an intro song glides down as you move on.
        let fade_len = Duration::from_millis(u64::from(collection.transition.audio_fade_ms.min(10_000)));
        if !fade_len.is_zero() {
            for gone in last_feeds.iter().filter(|f| !f.muted && !feeds.iter().any(|n| n.id == f.id)) {
                if !fading.iter().any(|(f, _, _)| f.id == gone.id) && sources.contains_key(&gone.source) {
                    fading.push((gone.clone(), next, fade_len));
                }
            }
        }
        last_feeds = feeds.clone();
        fading.retain(|(f, start, len)| {
            next.saturating_duration_since(*start) < *len && !feeds.iter().any(|n| n.id == f.id) && sources.contains_key(&f.source)
        });
        for (f, start, len) in &fading {
            let t = next.saturating_duration_since(*start).as_secs_f32() / len.as_secs_f32();
            // Equal-power-ish curve: most of the drop happens in the second half.
            let gain = (1.0 - t).clamp(0.0, 1.0).powf(1.6);
            if let Some(buffer) = sources.get(&f.source).and_then(|s| s.feed()) {
                feeds.push(FeedDesc { volume: f.volume * gain, buffer, ..f.clone() });
            }
        }
        if let Some(buffer) = transition.as_ref().and_then(|t| t.stinger.as_ref()).and_then(|s| s.feed()) {
            feeds.push(FeedDesc { id: "stinger".into(), source: "stinger".into(), buffer, volume: 1.0, muted: false, tracks: 0b11_1111, monitor: crate::audio::MonitorMode::Off });
        }
        let signature: String = feeds.iter().map(|f| format!("{}|{}|{}|{};", f.id, f.volume, f.muted, f.tracks)).collect();
        if signature != feed_signature {
            feed_signature = signature;
            mixer.set_feeds(feeds);
        }

        // --- Draw -----------------------------------------------------------------------------------
        let canvas = (canvas_width as f32, canvas_height as f32);
        let scenes = [to_scene, from_scene, overlay_scene];
        let (draw, transition_draw) = scene_frame(scenes, transition.as_ref(), &sources, &visibility, next, canvas, None);

        let request = FrameRequest {
            preview: preview_active && tick.is_multiple_of(preview_every),
            nv12: outputs.values().any(|r| r.iso.is_none() && !r.vertical),
            canvas_rgba: !screenshots.is_empty(),
        };
        let studio_draw = studio_scene.map(|s| draw_list(Some(s), &sources, &visibility, next, canvas, None));
        let out = compositor.render(&draw, transition_draw.as_ref(), studio_draw.as_deref(), request);
        drop(studio_draw);
        drop(transition_draw);
        drop(draw);

        // --- Vertical canvas (Shorts / TikTok): same scenes, upright layout ------------------------
        let wants_vertical = collection.vertical.enabled || outputs.values().any(|r| r.vertical || r.dual);
        if !wants_vertical {
            vertical = None;
        } else {
            // A running vertical output keeps its size until it stops.
            let busy = outputs.values().any(|r| r.vertical || r.dual);
            let size = collection.vertical.size();
            let rebuild = match &vertical {
                None => true,
                Some(v) => !busy && (v.canvas_width, v.canvas_height) != size,
            };
            if rebuild {
                vertical = Some(compositor.sibling(size.0, size.1, vertical_preview_width(config.preview_width, (canvas_width, canvas_height), size)));
            }
        }
        let mut vertical_planes = None;
        if let Some(vc) = vertical.as_mut() {
            let vcanvas = (vc.canvas_width as f32, vc.canvas_height as f32);
            let (vdraw, vtrans) = scene_frame(scenes, transition.as_ref(), &sources, &visibility, next, vcanvas, Some(canvas));
            let vrequest = FrameRequest {
                preview: collection.vertical.enabled && request.preview,
                nv12: outputs.values().any(|r| r.vertical || r.dual),
                canvas_rgba: false,
            };
            let vout = vc.render(&vdraw, vtrans.as_ref(), None, vrequest);
            if let Some((width, height, data)) = vout.preview {
                let frame = PreviewFrame::plain(width, height, data, false, true);
                let _ = on_preview.call(frame, ThreadsafeFunctionCallMode::NonBlocking);
            }
            vertical_planes = vout.nv12;
        }

        // --- Multiview: every scene small, a few times a second -------------------------------------
        let mv = &collection.multiview;
        if mv.enabled && preview_active && !collection.scenes.is_empty() {
            let every = (f64::from(fps) / f64::from(mv.fps.clamp(1, 30))).round().max(1.0) as u64;
            if tick.is_multiple_of(every) {
                let shown: Vec<&crate::scene::SceneDesc> = collection.scenes.iter().take(MULTIVIEW_MAX).collect();
                let lists: Vec<Vec<DrawItem<'_>>> = shown.iter().map(|s| draw_list(Some(s), &sources, &visibility, next, canvas, None)).collect();
                let ids: Vec<String> = shown.iter().map(|s| s.id.clone()).collect();
                let got = compositor.multiview(&lists, mv.cell_width);
                drop(lists);
                let prev_ids = std::mem::replace(&mut multiview_ids, ids);
                if let Some(f) = got {
                    if f.count as usize == prev_ids.len() {
                        let frame = PreviewFrame { width: f.width, height: f.height, data: f.data.into(), studio: false, vertical: false, multiview: true, cols: f.cols, cell_width: f.cell_width, cell_height: f.cell_height, scenes: prev_ids };
                        let _ = on_preview.call(frame, ThreadsafeFunctionCallMode::NonBlocking);
                    }
                }
            }
        } else if !multiview_ids.is_empty() {
            multiview_ids.clear();
            compositor.drop_multiview();
        }

        if let Some((width, height, data)) = out.studio {
            let frame = PreviewFrame::plain(width, height, data, true, false);
            let _ = on_preview.call(frame, ThreadsafeFunctionCallMode::NonBlocking);
        }
        if let Some((width, height, data)) = out.preview {
            let frame = PreviewFrame::plain(width, height, data, false, false);
            let _ = on_preview.call(frame, ThreadsafeFunctionCallMode::NonBlocking);
        }

        // Readback is pipelined: the planes that come back are the previous tick's frame.
        if let Some((y, uv)) = out.nv12 {
            let index = tick.saturating_sub(1);
            let frame = Arc::new(Nv12Frame { index, canvas: 0, y, uv });
            for r in outputs.values_mut().filter(|r| r.iso.is_none() && !r.vertical) {
                r.start_tick.get_or_insert(index);
                r.output.push_video(frame.clone());
            }
        }
        if let Some((y, uv)) = vertical_planes {
            let index = tick.saturating_sub(1);
            // canvas 1: a Dual Format stream tells it apart from the main picture; an output of the
            // vertical canvas alone takes every frame it gets.
            let frame = Arc::new(Nv12Frame { index, canvas: 1, y, uv });
            for r in outputs.values_mut().filter(|r| r.vertical || r.dual) {
                if r.vertical {
                    r.start_tick.get_or_insert(index);
                }
                r.output.push_video(frame.clone());
            }
        }
        // Separate recordings waiting for their source: start the ones whose source is up now.
        if !waiting_isos.is_empty() {
            let mut i = 0;
            while i < waiting_isos.len() {
                let (cw, ch) = if matches!(waiting_isos[i].1.target, Target::Replay { .. }) { (0, 0) } else { (canvas_width, canvas_height) };
                let size = waiting_isos[i].1.source.as_ref().and_then(|d| iso_size(&sources, d, cw, ch));
                if size.is_some() {
                    let (id, request, path) = waiting_isos.remove(i);
                    let running = open_output(&id, request, path, size, (canvas_width, canvas_height, fps), (0, 0), &mixer);
                    outputs.insert(id, running);
                } else {
                    i += 1;
                }
            }
        }
        // Editable recording: sources recorded on their own, same tick numbers as the canvas
        // (read back a frame later, like the main video).
        {
            let mut ids: Vec<&String> = Vec::new();
            let mut jobs: Vec<IsoJob<'_>> = Vec::new();
            // "Only while on stream" applies while you're live: recording alone, the encoder has
            // room for every source the whole time.
            let live_now = outputs.values().any(|r| r.is_stream);
            for (id, r) in outputs.iter() {
                let Some((key, w, h)) = &r.iso else { continue };
                // Off the program: nothing recorded, the encoder rests, and the file's timestamps
                // keep the gap (an editor lines it up by them).
                if r.only_live && live_now && !on_program.contains(key) {
                    continue;
                }
                let Some(texture) = sources.get(key).and_then(|s| s.texture.as_ref()) else { continue };
                ids.push(id);
                jobs.push(IsoJob { id: id.as_str(), texture, width: *w, height: *h });
            }
            let planes = compositor.sources_nv12(&jobs);
            let ids: Vec<String> = ids.into_iter().cloned().collect();
            drop(jobs);
            let index = tick.saturating_sub(1);
            for (id, frame) in ids.iter().zip(planes) {
                let (Some((y, uv)), Some(r)) = (frame, outputs.get_mut(id)) else { continue };
                r.start_tick.get_or_insert(index);
                r.output.push_video(Arc::new(Nv12Frame { index, canvas: 0, y, uv }));
            }
        }

        // A recording that failed (disk full, bad folder) ends by itself: report it and clean up.
        let failed: Vec<String> = outputs.iter().filter(|(_, r)| r.output.has_ended()).map(|(id, _)| id.clone()).collect();
        // Background removal that can't run (no ONNX Runtime, no model): said once.
        if !seg_error_told {
            if let Some(e) = crate::segment::error() {
                last_error = Some(e);
                seg_error_told = true;
            }
        }
        for id in failed {
            if let Some(r) = outputs.remove(&id) {
                mixer.remove_sink(&id);
                let stats = r.output.stats();
                last_error = stats.error.clone().or(last_error);
                ended.push(OutputStatus { id, path: stats.path.clone().or_else(|| r.path.clone()), stats, start_tick: r.start_tick });
                let _ = r.output.stop();
            }
        }

        if let Some(rgba) = out.canvas_rgba {
            // PNG encoding takes tens of ms at 1080p; do it off the render thread so the
            // preview and outputs never hitch when someone takes a screenshot.
            let jobs: Vec<_> = screenshots.drain(..).collect();
            let rgba = Arc::new(rgba);
            for (path, reply) in jobs {
                let rgba = rgba.clone();
                std::thread::spawn(move || {
                    if let Some(parent) = std::path::Path::new(&path).parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let result = image::save_buffer(&path, &rgba, canvas_width, canvas_height, image::ExtendedColorType::Rgba8)
                        .map(|()| path.clone())
                        .map_err(|e| format!("Couldn't save the screenshot: {e}"));
                    let _ = reply.send(result);
                });
            }
        }

        // --- Stats ----------------------------------------------------------------------------
        stat_frames += 1;
        stat_busy += frame_start.elapsed();
        let since = stat_since.elapsed();
        if since >= Duration::from_millis(500) {
            let mut s = lock(&status);
            s.render_fps = f64::from(stat_frames) / since.as_secs_f64();
            s.frame_ms = stat_busy.as_secs_f64() * 1000.0 / f64::from(stat_frames);
            s.lagged_frames = lagged;
            s.outputs = outputs
                .iter()
                .map(|(id, r)| {
                    let stats = r.output.stats();
                    OutputStatus { id: id.clone(), path: stats.path.clone().or_else(|| r.path.clone()), stats, start_tick: r.start_tick }
                })
                .chain(ended.iter().cloned())
                .collect();
            s.sources = collection
                .scenes
                .iter()
                .flat_map(|scene| scene.items.iter())
                .map(|it| match sources.get(&it.source.key()) {
                    Some(src) => SourceStatus { id: it.id.clone(), width: src.width, height: src.height, error: src.error() },
                    None => SourceStatus { id: it.id.clone(), ..Default::default() },
                })
                .collect();
            s.last_error = last_error.clone();
            stat_frames = 0;
            stat_busy = Duration::ZERO;
            stat_since = Instant::now();
        }

        // --- Pace to the canvas FPS -----------------------------------------------------------
        tick += 1;
        next += interval;
        let now = Instant::now();
        if next > now {
            // Sleep most of the wait, then finish it precisely: an even tick is what lets
            // evenly paced camera frames land one per frame (no doubled or skipped frames).
            let wait = next - now;
            if wait > Duration::from_micros(1500) {
                std::thread::sleep(wait - Duration::from_millis(1));
            }
            while Instant::now() < next {
                std::thread::yield_now();
            }
        } else if now - next > interval {
            // Fell more than a frame behind: skip the missed ticks so we don't burst.
            let missed = ((now - next).as_secs_f64() / interval.as_secs_f64()) as u64;
            lagged += missed;
            tick += missed;
            next += interval * missed as u32;
        }
    }

    lock(&status).running = false;
    // Dropping `sources` stops their capture threads.
}
