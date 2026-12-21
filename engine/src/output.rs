//! Outputs: recording to a file and streaming over RTMP/RTMPS, each on its own thread with its
//! own FFmpeg encoders.
//!
//! The render thread hands every output the same NV12 frame (converted on the GPU); the audio
//! mixer hands every output the same block of track mixes. An output thread encodes the video
//! (NVENC / AMF / QuickSync / x264), encodes one AAC stream per audio track it carries, and
//! writes them to an MP4/MKV file or an FLV stream. If a stream's connection drops it reconnects.
//!
//! The stream's video bitrate can be changed while live: NVENC and x264 (through FFmpeg) pick up
//! a new bitrate on the next frame without restarting the encoder.
//!
//! Recordings can use H.264, HEVC or AV1 (streams stay H.264: what Twitch and Kick take), and can
//! be split into parts (e.g. every hour) so a 12-hour stream isn't one giant file. A replay
//! buffer is an output that keeps the last N seconds of encoded packets in memory and writes them
//! to an MP4 when asked.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use ffmpeg_next as ff;
use ff::{codec, color, encoder, format, frame, Dictionary, Packet, Rational};

use crate::audio::{MixBlock, StemBlock, SAMPLE_RATE, TRACKS};

const RECONNECT_EVERY: Duration = Duration::from_secs(3);
/// If an output falls this many frames behind (slow network/encoder), new frames are dropped.
const MAX_PENDING_FRAMES: usize = 90;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

pub fn init() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| {
        let _ = ff::init();
        ff::format::network::init();
        ff::util::log::set_level(ff::util::log::Level::Fatal);
    });
}

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    /// `container` is "mp4" or "matroska".
    File { path: String, container: String },
    /// Full RTMP(S) URL including the stream key.
    Stream { url: String },
    /// Keep the last `seconds` in memory; `save_replay` writes them to an MP4.
    Replay { seconds: u32 },
    /// The program as "Metrr Virtual Camera" (Windows 11; see virtualcam.rs).
    VirtualCam,
}

#[derive(Clone, Debug)]
pub struct OutputConfig {
    pub target: Target,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// "auto", "nvenc", "amf", "qsv" or "x264".
    pub encoder: String,
    pub bitrate_kbps: u32,
    pub audio_bitrate_kbps: u32,
    /// Which audio tracks (0-based) this output carries, in order.
    pub tracks: Vec<usize>,
    /// Editable recording: one more audio track per mixer strip, after the mixes: (id, name).
    pub stems: Vec<(String, String)>,
    /// "h264" (default), "hevc" or "av1". Streams always use H.264.
    pub codec: String,
    /// Recordings: start a new file ("… (part 2)") every this many seconds; 0 = one file.
    pub segment_seconds: u32,
    /// Enhanced Broadcasting (multitrack): the video tracks to send, in order (track 0 first).
    /// Empty: one video track at the output's size, as usual.
    pub renditions: Vec<Rendition>,
    /// Size of the vertical canvas, for renditions made from it.
    pub vertical_size: (u32, u32),
    /// Encoder tuning a rendition can set (0 / empty = the defaults).
    pub keyint_sec: u32,
    pub b_frames: Option<u32>,
    pub preset: String,
    pub profile: String,
}

/// One video track of a multitrack stream: which canvas, scaled to what, encoded how.
#[derive(Clone, Debug, PartialEq)]
pub struct Rendition {
    /// 0 = the main canvas, 1 = the vertical canvas.
    pub canvas: u8,
    pub width: u32,
    pub height: u32,
    /// Frames per second of this track (the canvas rate, or a whole fraction of it).
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub keyint_sec: u32,
    pub b_frames: u32,
    /// "nvenc", "amf", "qsv", "x264" or "" (the output's encoder).
    pub encoder: String,
    /// NVENC preset ("p1".."p7"), or "" for Metrr's default.
    pub preset: String,
    /// "high", "main", "baseline" or "".
    pub profile: String,
}

impl OutputConfig {
    pub(crate) fn is_stream(&self) -> bool {
        matches!(self.target, Target::Stream { .. })
    }
    fn codec(&self) -> &str {
        if self.is_stream() {
            return "h264";
        }
        match self.codec.as_str() {
            "hevc" => "hevc",
            "av1" => "av1",
            _ => "h264",
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct EncoderInfo {
    pub id: &'static str,
    pub name: &'static str,
    /// "h264", "hevc" or "av1"
    pub codec: &'static str,
    pub available: bool,
}

/// (encoder id, display name). "x264" means "software" for every codec. "vt" is Apple's
/// VideoToolbox (macOS: the Mac's own hardware encoder, Intel or Apple silicon).
const VIDEO_ENCODERS: [(&str, &str); 5] =
    [("nvenc", "NVIDIA NVENC"), ("amf", "AMD AMF"), ("qsv", "Intel QuickSync"), ("vt", "Apple VideoToolbox"), ("x264", "Software")];
pub const CODECS: [&str; 3] = ["h264", "hevc", "av1"];

fn ff_name(id: &str, codec: &str) -> Option<&'static str> {
    Some(match (codec, id) {
        ("h264", "nvenc") => "h264_nvenc",
        ("h264", "amf") => "h264_amf",
        ("h264", "qsv") => "h264_qsv",
        ("h264", "vt") => "h264_videotoolbox",
        ("h264", "x264") => "libx264",
        ("hevc", "nvenc") => "hevc_nvenc",
        ("hevc", "amf") => "hevc_amf",
        ("hevc", "qsv") => "hevc_qsv",
        ("hevc", "vt") => "hevc_videotoolbox",
        ("hevc", "x264") => "libx265",
        ("av1", "nvenc") => "av1_nvenc",
        ("av1", "amf") => "av1_amf",
        ("av1", "qsv") => "av1_qsv",
        ("av1", "x264") => "libsvtav1",
        _ => return None,
    })
}

/// The encoders this kind of computer can have: VideoToolbox only on a Mac, the GPU makers' encoders
/// (NVENC, AMF, QuickSync) only on Windows / Linux. Software everywhere.
fn platform_encoders() -> impl Iterator<Item = (&'static str, &'static str)> {
    VIDEO_ENCODERS.into_iter().filter(|(id, _)| match *id {
        "vt" => cfg!(target_os = "macos"),
        "nvenc" | "amf" | "qsv" => !cfg!(target_os = "macos"),
        _ => true,
    })
}

fn display_name(id: &str) -> &'static str {
    VIDEO_ENCODERS.iter().find(|e| e.0 == id).map_or("Unknown", |e| e.1)
}

fn codec_label(codec: &str) -> &'static str {
    match codec {
        "hevc" => "HEVC",
        "av1" => "AV1",
        _ => "H.264",
    }
}

/// Settings for one hardware/software encoder. CBR for streams (what platforms expect),
/// quality-leaning VBR at the same average for recordings.
fn encoder_options(id: &str, codec: &str, stream: bool, preset: &str, profile_wanted: &str) -> Dictionary<'static> {
    let mut o = Dictionary::new();
    // H.264 "high", HEVC "main"; AV1 encoders pick their own.
    let profile = match codec {
        "h264" if ["high", "main", "baseline"].contains(&profile_wanted) => Some(profile_wanted),
        "h264" => Some("high"),
        "hevc" => Some("main"),
        _ => None,
    };
    match id {
        "nvenc" => {
            let p = if preset.len() == 2 && preset.starts_with('p') && (b'1'..=b'7').contains(&preset.as_bytes()[1]) { preset } else { "p5" };
            o.set("preset", p);
            o.set("tune", "hq");
            o.set("rc", if stream { "cbr" } else { "vbr" });
            if let Some(p) = profile {
                o.set("profile", p);
            }
        }
        "amf" => {
            o.set("usage", "transcoding");
            o.set("quality", "quality");
            o.set("rc", if stream { "cbr" } else { "vbr_peak" });
            if let Some(p) = profile {
                o.set("profile", p);
            }
        }
        "qsv" => {
            o.set("preset", "medium");
            if let Some(p) = profile {
                o.set("profile", p);
            }
        }
        "vt" => {
            // Hardware only: a silent fallback to Apple's software encoder can't keep up live.
            o.set("allow_sw", "0");
            o.set("realtime", "1");
            if let Some(p) = profile {
                o.set("profile", p);
            }
        }
        _ if codec == "hevc" => {
            o.set("preset", "veryfast");
        }
        _ if codec == "av1" => {
            o.set("preset", "10"); // SVT-AV1: 0 (slowest) .. 13 (fastest); 10 keeps up live
        }
        _ => {
            o.set("preset", "veryfast");
            o.set("profile", profile.unwrap_or("high"));
            // Bitrate is capped by VBV (maxrate = bitrate) rather than strict NAL-HRD CBR:
            // x264 refuses live bitrate changes when NAL-HRD is on, and platforms accept this.
            if stream {
                o.set("x264-params", "force-cfr=1");
            }
        }
    }
    o
}

struct VideoEnc {
    enc: encoder::Video,
    id: &'static str,
    ff: &'static str,
    codec: &'static str,
    time_base: Rational,
}

fn open_video(id: &'static str, cfg: &OutputConfig, global_header: bool) -> Result<VideoEnc, String> {
    let codec_id: &'static str = CODECS.iter().find(|c| **c == cfg.codec()).copied().unwrap_or("h264");
    let name = ff_name(id, codec_id).ok_or("Unknown encoder")?;
    let codec = encoder::find_by_name(name).ok_or_else(|| format!("{} {} isn't included in this FFmpeg", display_name(id), codec_label(codec_id)))?;
    let mut v = codec::context::Context::new_with_codec(codec)
        .encoder()
        .video()
        .map_err(|e| e.to_string())?;

    let fps = cfg.fps as i32;
    let bitrate = cfg.bitrate_kbps as usize * 1000;
    v.set_width(cfg.width);
    v.set_height(cfg.height);
    v.set_format(format::Pixel::NV12);
    v.set_time_base(Rational::new(1, fps));
    v.set_frame_rate(Some(Rational::new(fps, 1)));
    let keyint = if cfg.keyint_sec > 0 { cfg.keyint_sec.min(10) } else { 2 };
    v.set_gop(cfg.fps * keyint); // keyframe every 2 s (what Twitch/YouTube want)
    v.set_max_b_frames(cfg.b_frames.map_or(2, |b| b.min(4) as usize));
    v.set_bit_rate(bitrate);
    v.set_max_bit_rate(if cfg.is_stream() { bitrate } else { bitrate * 3 / 2 });
    v.set_colorspace(color::Space::BT709);
    v.set_color_range(color::Range::MPEG);
    v.set_color_primaries(color::Primaries::BT709);
    v.set_color_transfer_characteristic(color::TransferCharacteristic::BT709);
    unsafe {
        (*v.as_mut_ptr()).rc_buffer_size = bitrate as i32 * if cfg.is_stream() { 1 } else { 2 };
    }
    if global_header {
        v.set_flags(codec::Flags::GLOBAL_HEADER);
    }
    let enc = v
        .open_with(encoder_options(id, codec_id, cfg.is_stream(), &cfg.preset, &cfg.profile))
        .map_err(|e| format!("{} {} couldn't start: {e}", display_name(id), codec_label(codec_id)))?;
    Ok(VideoEnc { enc, id, ff: name, codec: codec_id, time_base: Rational::new(1, fps) })
}

/// Open the configured encoder, or the first one that works when set to "auto".
fn open_video_any(cfg: &OutputConfig, global_header: bool) -> Result<VideoEnc, String> {
    let ids: Vec<&'static str> = if cfg.encoder == "auto" {
        platform_encoders().map(|e| e.0).collect()
    } else {
        VIDEO_ENCODERS.iter().map(|e| e.0).filter(|id| *id == cfg.encoder).collect()
    };
    let mut last_err = format!("No {} encoder available on this PC", codec_label(cfg.codec()));
    for id in ids {
        match open_video(id, cfg, global_header) {
            Ok(v) => return Ok(v),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

/// Which encoders actually start on this PC, for each codec (probed once).
pub fn list_encoders() -> Vec<EncoderInfo> {
    static CACHE: OnceLock<Vec<EncoderInfo>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            init();
            let mut out = Vec::new();
            for codec in CODECS {
                let probe = OutputConfig {
                    target: Target::File { path: String::new(), container: "mp4".into() },
                    width: 1280,
                    height: 720,
                    fps: 30,
                    encoder: String::new(),
                    bitrate_kbps: 2500,
                    audio_bitrate_kbps: 160,
                    tracks: vec![],
                    stems: vec![],
                    codec: codec.into(),
                    segment_seconds: 0,
                    renditions: Vec::new(), vertical_size: (0, 0), keyint_sec: 0, b_frames: None, preset: String::new(), profile: String::new(),
                };
                for (id, name) in platform_encoders() {
                    out.push(EncoderInfo { id, name, codec, available: open_video(id, &probe, false).is_ok() });
                }
            }
            out
        })
        .clone()
}

struct AudioEnc {
    enc: encoder::Audio,
    track: usize,
    /// A strip's own sound (editable recording) instead of a track mix.
    stem: Option<String>,
    stream_index: usize,
    /// Samples waiting to fill the next AAC frame: (left, right).
    pending: VecDeque<(f32, f32)>,
    frame_size: usize,
    pts: i64,
}

fn open_audio(track: usize, kbps: u32, global_header: bool) -> Result<AudioEnc, String> {
    let codec = encoder::find(codec::Id::AAC).ok_or("No AAC encoder")?;
    let mut a = codec::context::Context::new_with_codec(codec)
        .encoder()
        .audio()
        .map_err(|e| e.to_string())?;
    a.set_rate(SAMPLE_RATE as i32);
    a.set_channel_layout(ff::ChannelLayout::STEREO);
    a.set_format(format::Sample::F32(format::sample::Type::Planar));
    a.set_bit_rate(kbps as usize * 1000);
    a.set_time_base(Rational::new(1, SAMPLE_RATE as i32));
    if global_header {
        a.set_flags(codec::Flags::GLOBAL_HEADER);
    }
    let enc = a.open_with(Dictionary::new()).map_err(|e| format!("AAC encoder couldn't start: {e}"))?;
    let frame_size = (enc.frame_size() as usize).max(1);
    Ok(AudioEnc { enc, track, stem: None, stream_index: 0, pending: VecDeque::new(), frame_size, pts: 0 })
}

/// HEVC in MP4 tagged "hvc1" (what Windows, Apple and most editors expect) rather than "hev1".
fn hvc1_tag(st: &mut format::stream::StreamMut, codec: &str, container: &str) {
    if codec == "hevc" && container == "mp4" {
        unsafe {
            let tag = u32::from_le_bytes(*b"hvc1");
            (*(*st.as_mut_ptr()).codecpar).codec_tag = tag;
        }
    }
}

/// "C:/Videos/Stream.mkv", 2 -> "C:/Videos/Stream (part 2).mkv"
pub fn part_path(path: &str, part: u32) -> String {
    if part <= 1 {
        return path.to_string();
    }
    let p = std::path::Path::new(path);
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let name = format!("{stem} (part {part}){ext}");
    p.with_file_name(name).to_string_lossy().into_owned()
}

// ---------------------------------------------------------------------------------------------
// A session: one open file or one connection
// ---------------------------------------------------------------------------------------------

pub struct Nv12Frame {
    /// Render tick number; consecutive frames have consecutive indexes (gaps = skipped ticks).
    pub index: u64,
    /// Which canvas: 0 = main, 1 = vertical (multitrack streams get both).
    pub canvas: u8,
    pub y: Vec<u8>,
    pub uv: Vec<u8>,
}

/// One video track being encoded: from which canvas, scaled how, every how many frames.
struct VTrack {
    enc: VideoEnc,
    stream: usize,
    canvas: u8,
    /// Size of the canvas frames coming in.
    src: (u32, u32),
    /// Canvas size → track size (None when they're the same).
    scaler: Option<ff::software::scaling::Context>,
    src_frame: Option<frame::Video>,
    frame: frame::Video,
    /// Encode every `step`th canvas frame (60 fps canvas, 30 fps track: 2).
    step: u64,
}

/// Enhanced Broadcasting: one video track scaled and encoded on its own thread, so the tracks
/// run side by side instead of one after another.
struct Worker {
    canvas: u8,
    step: u64,
    stream: usize,
    time_base: Rational,
    tx: Option<mpsc::SyncSender<(Arc<Nv12Frame>, i64)>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

/// From a track thread: an encoded packet (in the encoder's time base) or what went wrong.
type WorkerMsg = (usize, Result<Packet, String>);

/// The track thread: copy (and scale) each frame, encode it, hand the packets back.
fn track_thread(mut enc: VideoEnc, src: (u32, u32), size: (u32, u32), index: usize, rx: mpsc::Receiver<(Arc<Nv12Frame>, i64)>, out: mpsc::Sender<WorkerMsg>) {
    let fail = |e: String| {
        let _ = out.send((index, Err(e)));
    };
    // Area averaging: fast, and sharp when shrinking (every track here is the canvas or smaller).
    let mut scaler = if src != size {
        match ff::software::scaling::Context::get(format::Pixel::NV12, src.0, src.1, format::Pixel::NV12, size.0, size.1, ff::software::scaling::Flags::AREA) {
            Ok(c) => Some(c),
            Err(e) => return fail(format!("Couldn't scale to {}x{}: {e}", size.0, size.1)),
        }
    } else {
        None
    };
    let mut src_frame = scaler.as_ref().map(|_| frame::Video::new(format::Pixel::NV12, src.0, src.1));
    let mut frame = frame::Video::new(format::Pixel::NV12, size.0, size.1);
    let drain = |enc: &mut VideoEnc| -> bool {
        let mut pkt = Packet::empty();
        while enc.enc.receive_packet(&mut pkt).is_ok() {
            if out.send((index, Ok(std::mem::replace(&mut pkt, Packet::empty())))).is_err() {
                return false;
            }
        }
        true
    };
    let mut misfits = 0u32;
    while let Ok((f, pts)) = rx.recv() {
        let (sw, sh) = (src.0 as usize, src.1 as usize);
        if f.y.len() < sw * sh || f.uv.len() < sw * sh / 2 {
            // A frame from before the canvas changed size is fine; two seconds of them means this
            // track gets nothing, and the server would wait for it. Say so (the stream reconnects).
            misfits += 1;
            if misfits == 120 {
                return fail(format!("Video track {} gets frames of the wrong size (expects {}×{}); the vertical canvas may have changed size", index + 1, src.0, src.1));
            }
            continue;
        }
        misfits = 0;
        let target = src_frame.as_mut().unwrap_or(&mut frame);
        for (plane, data, rows) in [(0, &f.y, sh), (1, &f.uv, sh / 2)] {
            let stride = target.stride(plane);
            let dst = target.data_mut(plane);
            for r in 0..rows {
                dst[r * stride..r * stride + sw].copy_from_slice(&data[r * sw..(r + 1) * sw]);
            }
        }
        drop(f);
        if let (Some(sc), Some(sf)) = (scaler.as_mut(), src_frame.as_ref()) {
            if let Err(e) = sc.run(sf, &mut frame) {
                return fail(format!("Scaling failed: {e}"));
            }
        }
        frame.set_pts(Some(pts));
        if let Err(e) = enc.enc.send_frame(&frame) {
            return fail(format!("Video encoder error: {e}"));
        }
        if !drain(&mut enc) {
            return;
        }
    }
    // Stopped: the last frames still in the encoder.
    let _ = enc.enc.send_eof();
    drain(&mut enc);
}

struct Session {
    octx: format::context::Output,
    videos: Vec<VTrack>,
    workers: Vec<Worker>,
    packets: Option<mpsc::Receiver<WorkerMsg>>,
    /// "NVIDIA H.264 × 4 tracks" (the encoders live on their threads once those start).
    name: String,
    audio: Vec<AudioEnc>,
    first_index: Option<u64>,
    bitrate_kbps: u32,
    bytes: u64,
    /// Bytes sent per video track (Enhanced Broadcasting: shows which track goes over its bitrate).
    track_bytes: Vec<u64>,
    /// Enhanced Broadcasting: frames say which canvas they're from. Otherwise every frame is ours.
    multi: bool,
}

impl Session {
    fn open(cfg: &OutputConfig) -> Result<Self, String> {
        let (dest, container) = match &cfg.target {
            Target::File { path, container } => (path.clone(), container.clone()),
            Target::Stream { url } => (url.clone(), "flv".to_string()),
            Target::Replay { .. } | Target::VirtualCam => return Err("This output isn't written like this".into()),
        };
        let mut opts = Dictionary::new();
        if cfg.is_stream() {
            opts.set("rw_timeout", "10000000"); // 10 s: don't hang forever on a dead connection
        }
        let mut octx = format::output_as_with(&dest, &container, opts).map_err(|e| {
            if cfg.is_stream() {
                format!("Couldn't connect to the server: {e}")
            } else {
                format!("Couldn't create the file: {e}")
            }
        })?;
        let global_header = octx.format().flags().contains(format::Flags::GLOBAL_HEADER);

        // One video track, or (Enhanced Broadcasting) several: track 0 first, the order Twitch gave.
        let tracks: Vec<(OutputConfig, u8, (u32, u32))> = if cfg.renditions.is_empty() {
            vec![(cfg.clone(), 0, (cfg.width, cfg.height))]
        } else {
            cfg.renditions
                .iter()
                .map(|r| {
                    let src = if r.canvas == 1 { cfg.vertical_size } else { (cfg.width, cfg.height) };
                    let mut c = cfg.clone();
                    c.width = r.width.max(64) & !1;
                    c.height = r.height.max(64) & !1;
                    c.fps = r.fps.clamp(1, cfg.fps.max(1));
                    c.bitrate_kbps = r.bitrate_kbps.max(100);
                    c.keyint_sec = r.keyint_sec;
                    c.b_frames = Some(r.b_frames);
                    c.preset = r.preset.clone();
                    c.profile = r.profile.clone();
                    if !r.encoder.is_empty() {
                        c.encoder = r.encoder.clone();
                    }
                    c.renditions = Vec::new();
                    (c, r.canvas, src)
                })
                .collect()
        };
        let mut videos = Vec::with_capacity(tracks.len());
        for (tc, canvas, src) in tracks {
            let enc = open_video_any(&tc, global_header)?;
            let stream = {
                let mut st = octx.add_stream(encoder::find_by_name(enc.ff)).map_err(|e| e.to_string())?;
                st.set_parameters(&enc.enc);
                st.set_time_base(enc.time_base);
                hvc1_tag(&mut st, enc.codec, &container);
                st.index()
            };
            let scaler = if src != (tc.width, tc.height) {
                Some(
                    ff::software::scaling::Context::get(format::Pixel::NV12, src.0, src.1, format::Pixel::NV12, tc.width, tc.height, ff::software::scaling::Flags::BICUBIC)
                        .map_err(|e| format!("Couldn't scale to {}x{}: {e}", tc.width, tc.height))?,
                )
            } else {
                None
            };
            let src_frame = scaler.as_ref().map(|_| frame::Video::new(format::Pixel::NV12, src.0, src.1));
            let step = u64::from((cfg.fps / tc.fps.max(1)).max(1));
            let frame = frame::Video::new(format::Pixel::NV12, tc.width, tc.height);
            videos.push(VTrack { enc, stream, canvas, src, scaler, src_frame, frame, step });
        }

        let mut audio = Vec::new();
        for &track in &cfg.tracks {
            let mut a = open_audio(track, cfg.audio_bitrate_kbps, global_header)?;
            let mut st = octx.add_stream(encoder::find(codec::Id::AAC)).map_err(|e| e.to_string())?;
            st.set_parameters(&a.enc);
            st.set_time_base(Rational::new(1, SAMPLE_RATE as i32));
            a.stream_index = st.index();
            audio.push(a);
        }
        // Stems: each strip on its own track, named after it, for editing.
        for (id, name) in &cfg.stems {
            let mut a = open_audio(0, cfg.audio_bitrate_kbps.max(192), global_header)?;
            let mut st = octx.add_stream(encoder::find(codec::Id::AAC)).map_err(|e| e.to_string())?;
            st.set_parameters(&a.enc);
            st.set_time_base(Rational::new(1, SAMPLE_RATE as i32));
            let mut meta = Dictionary::new();
            meta.set("title", name);
            meta.set("handler_name", name);
            st.set_metadata(meta);
            a.stream_index = st.index();
            a.stem = Some(id.clone());
            audio.push(a);
        }
        // Name the mixes too, so editors show "Track 1" rather than a blank.
        for (i, &track) in cfg.tracks.iter().enumerate() {
            if !cfg.stems.is_empty() {
                if let Some(mut st) = octx.stream_mut(audio[i].stream_index) {
                    let mut meta = Dictionary::new();
                    meta.set("title", &format!("Mix: Track {}", track + 1));
                    meta.set("handler_name", &format!("Mix: Track {}", track + 1));
                    st.set_metadata(meta);
                }
            }
        }

        // A live stream with several video tracks: FFmpeg's interleaver holds every packet until each
        // track has one (up to 10 s by default). One track running late then stalls the whole
        // stream and the server hangs up; half a second at most keeps the main picture flowing.
        if cfg.is_stream() && videos.len() > 1 {
            unsafe {
                (*octx.as_mut_ptr()).max_interleave_delta = 500_000;
            }
        }
        octx.write_header().map_err(|e| {
            if cfg.is_stream() {
                format!("The server refused the stream (check the stream key): {e}")
            } else {
                format!("Couldn't write the file: {e}")
            }
        })?;

        let name = {
            let v = &videos[0].enc;
            let n = format!("{} {}", display_name(v.id), codec_label(v.codec));
            if videos.len() > 1 { format!("{n} × {} tracks", videos.len()) } else { n }
        };
        let track_bytes = vec![0; videos.len()];
        let mut session = Self { octx, videos, workers: Vec::new(), packets: None, name, audio, first_index: None, bitrate_kbps: cfg.bitrate_kbps, bytes: 0, track_bytes,
            // One track from the main canvas (a stream scaled down from a bigger canvas) stays on
            // this thread, like any single-track output; several (Enhanced Broadcasting) get theirs.
            multi: cfg.renditions.len() > 1 || cfg.renditions.iter().any(|r| r.canvas == 1),
        };
        if session.multi {
            session.start_workers();
        }
        Ok(session)
    }

    /// Enhanced Broadcasting: every track onto its own thread.
    fn start_workers(&mut self) {
        let (ptx, prx) = mpsc::channel();
        for (i, v) in std::mem::take(&mut self.videos).into_iter().enumerate() {
            let VTrack { enc, stream, canvas, src, frame, step, .. } = v;
            let size = (frame.width(), frame.height());
            let time_base = enc.time_base;
            // A few frames of slack per track; past that the output falls behind and drops.
            let (tx, rx) = mpsc::sync_channel(6);
            let out = ptx.clone();
            let handle = std::thread::Builder::new()
                .name(format!("metrr-track-{i}"))
                .spawn(move || track_thread(enc, src, size, i, rx, out))
                .ok();
            self.workers.push(Worker { canvas, step, stream, time_base, tx: Some(tx), handle });
        }
        self.packets = Some(prx);
    }

    /// Write the packets the track threads have finished.
    fn write_worker_packets(&mut self, wait: bool) -> Result<(), String> {
        let Some(rx) = self.packets.take() else { return Ok(()) };
        let mut result = Ok(());
        loop {
            let msg = if wait { rx.recv().ok() } else { rx.try_recv().ok() };
            let Some((i, r)) = msg else { break };
            match r {
                Ok(mut pkt) => {
                    let w = &self.workers[i];
                    let tb = self.octx.stream(w.stream).map(|s| s.time_base()).unwrap_or(w.time_base);
                    pkt.set_stream(w.stream);
                    pkt.rescale_ts(w.time_base, tb);
                    self.bytes += pkt.size() as u64;
                    if let Some(b) = self.track_bytes.get_mut(i) {
                        *b += pkt.size() as u64;
                    }
                    if let Err(e) = pkt.write_interleaved(&mut self.octx) {
                        result = Err(format!("Write failed: {e}"));
                        break;
                    }
                }
                Err(e) => {
                    result = Err(e);
                    break;
                }
            }
        }
        self.packets = Some(rx);
        result
    }

    fn encoder_name(&self) -> String {
        self.name.clone()
    }

    /// Change the video bitrate on the fly (picked up by the encoder on the next frame).
    fn set_bitrate(&mut self, kbps: u32) {
        // Multitrack: Twitch set each track's bitrate; leave them alone.
        if kbps == self.bitrate_kbps || kbps == 0 || self.multi || self.videos.len() != 1 {
            return;
        }
        self.bitrate_kbps = kbps;
        let b = i64::from(kbps) * 1000;
        unsafe {
            let ctx = self.videos[0].enc.enc.as_mut_ptr();
            (*ctx).bit_rate = b;
            (*ctx).rc_max_rate = b;
            (*ctx).rc_buffer_size = b as i32;
        }
    }

    fn write_packets_video(&mut self, t: usize) -> Result<(), String> {
        let mut pkt = Packet::empty();
        while self.videos[t].enc.enc.receive_packet(&mut pkt).is_ok() {
            let v = &self.videos[t];
            let tb = self.octx.stream(v.stream).map(|s| s.time_base()).unwrap_or(v.enc.time_base);
            pkt.set_stream(v.stream);
            pkt.rescale_ts(v.enc.time_base, tb);
            self.bytes += pkt.size() as u64;
            if let Some(b) = self.track_bytes.get_mut(t) {
                *b += pkt.size() as u64;
            }
            pkt.write_interleaved(&mut self.octx).map_err(|e| format!("Write failed: {e}"))?;
        }
        Ok(())
    }

    fn write_packets_audio(&mut self, i: usize) -> Result<(), String> {
        let mut pkt = Packet::empty();
        while self.audio[i].enc.receive_packet(&mut pkt).is_ok() {
            let idx = self.audio[i].stream_index;
            let tb = self.octx.stream(idx).map(|s| s.time_base()).unwrap_or(Rational::new(1, SAMPLE_RATE as i32));
            pkt.set_stream(idx);
            pkt.rescale_ts(Rational::new(1, SAMPLE_RATE as i32), tb);
            self.bytes += pkt.size() as u64;
            pkt.write_interleaved(&mut self.octx).map_err(|e| format!("Write failed: {e}"))?;
        }
        Ok(())
    }

    fn video(&mut self, f: &Arc<Nv12Frame>) -> Result<(), String> {
        // Time starts with the first main-canvas frame; vertical frames from before it wait.
        let canvas = if self.multi { f.canvas } else { 0 };
        let first = match self.first_index {
            Some(i) => i,
            None if canvas == 0 => *self.first_index.insert(f.index),
            None => return Ok(()),
        };
        if f.index < first {
            return Ok(());
        }
        let n = f.index - first;
        if self.multi {
            for w in &self.workers {
                if w.canvas != canvas || n % w.step != 0 {
                    continue;
                }
                if let Some(tx) = &w.tx {
                    // Waits when that track is behind; the frame queue then fills and frames drop.
                    tx.send((Arc::clone(f), (n / w.step) as i64)).map_err(|_| "A video track stopped".to_string())?;
                }
            }
            return self.write_worker_packets(false);
        }
        for t in 0..self.videos.len() {
            let v = &mut self.videos[t];
            if v.canvas != canvas || n % v.step != 0 {
                continue;
            }
            let (sw, sh) = (v.src.0 as usize, v.src.1 as usize);
            if f.y.len() < sw * sh || f.uv.len() < sw * sh / 2 {
                continue; // a frame from before the canvas changed size
            }
            let target = v.src_frame.as_mut().unwrap_or(&mut v.frame);
            for (plane, src, rows, row_bytes) in [(0, &f.y, sh, sw), (1, &f.uv, sh / 2, sw)] {
                let stride = target.stride(plane);
                let dst = target.data_mut(plane);
                for r in 0..rows {
                    dst[r * stride..r * stride + row_bytes].copy_from_slice(&src[r * row_bytes..(r + 1) * row_bytes]);
                }
            }
            if let (Some(sc), Some(src)) = (v.scaler.as_mut(), v.src_frame.as_ref()) {
                sc.run(src, &mut v.frame).map_err(|e| format!("Scaling failed: {e}"))?;
            }
            v.frame.set_pts(Some((n / v.step) as i64));
            v.enc.enc.send_frame(&v.frame).map_err(|e| format!("Video encoder error: {e}"))?;
            self.write_packets_video(t)?;
        }
        Ok(())
    }

    fn audio(&mut self, block: &MixBlock, stems: Option<&StemBlock>) -> Result<(), String> {
        // Audio starts with the first video frame, so both begin at time zero.
        if self.first_index.is_none() {
            return Ok(());
        }
        let silence = vec![0.0f32; block[0].len()];
        for i in 0..self.audio.len() {
            let samples: &[f32] = match &self.audio[i].stem {
                // A strip that made no sound this block (not started, removed) is silence.
                Some(id) => stems.and_then(|s| s.iter().find(|(sid, _)| sid == id)).map_or(&silence[..], |(_, b)| &b[..]),
                None => &block[self.audio[i].track.min(TRACKS - 1)],
            };
            self.audio[i].pending.extend(samples.chunks_exact(2).map(|s| (s[0].clamp(-1.0, 1.0), s[1].clamp(-1.0, 1.0))));
            while self.audio[i].pending.len() >= self.audio[i].frame_size {
                let a = &mut self.audio[i];
                let n = a.frame_size;
                let mut fr = frame::Audio::new(format::Sample::F32(format::sample::Type::Planar), n, ff::ChannelLayout::STEREO);
                fr.set_rate(SAMPLE_RATE);
                for (k, (l, r)) in a.pending.drain(..n).enumerate() {
                    fr.plane_mut::<f32>(0)[k] = l;
                    fr.plane_mut::<f32>(1)[k] = r;
                }
                fr.set_pts(Some(a.pts));
                a.pts += n as i64;
                a.enc.send_frame(&fr).map_err(|e| format!("Audio encoder error: {e}"))?;
                self.write_packets_audio(i)?;
            }
        }
        Ok(())
    }

    /// Flush encoders and close the file / connection properly.
    fn finish(mut self) -> Result<(), String> {
        // Track threads: no more frames, let them flush, write what they made.
        for w in &mut self.workers {
            w.tx = None;
        }
        let handles: Vec<_> = self.workers.iter_mut().filter_map(|w| w.handle.take()).collect();
        for h in handles {
            let _ = h.join();
        }
        let _ = self.write_worker_packets(false);
        for t in 0..self.videos.len() {
            let _ = self.videos[t].enc.enc.send_eof();
            let _ = self.write_packets_video(t);
        }
        for i in 0..self.audio.len() {
            let _ = self.audio[i].enc.send_eof();
            let _ = self.write_packets_audio(i);
        }
        self.octx.write_trailer().map_err(|e| format!("Couldn't finish writing: {e}"))
    }
}

// ---------------------------------------------------------------------------------------------
// Output thread + handle
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct OutputStats {
    /// "starting", "connecting", "live", "recording", "reconnecting", "stopped", "error"
    pub state: String,
    pub encoder: String,
    pub kbps: f64,
    pub frames: u64,
    pub dropped: u64,
    pub seconds: f64,
    pub reconnects: u32,
    pub error: Option<String>,
    /// Several video tracks: each one's bitrate over the last second, in track order.
    pub track_kbps: Vec<f64>,
    /// The file being written now (changes when a recording starts a new part).
    pub path: Option<String>,
    /// Recordings split into parts: every part written so far, in order.
    pub parts: Vec<String>,
}

/// A request to write the replay buffer: (path, reply with the path written).
type ReplaySave = (String, Sender<Result<String, String>>);

pub struct Output {
    replay_tx: Sender<ReplaySave>,
    video_tx: Option<Sender<Arc<Nv12Frame>>>,
    pending: Arc<AtomicUsize>,
    bitrate: Arc<AtomicU32>,
    stop: Arc<AtomicBool>,
    stats: Arc<Mutex<OutputStats>>,
    thread: Option<JoinHandle<Result<(), String>>>,
}

impl Output {
    /// Start an output. `audio_rx` should already be subscribed to the mixer.
    pub fn start(config: OutputConfig, audio_rx: Receiver<Arc<MixBlock>>, stems_rx: Option<Receiver<Arc<StemBlock>>>) -> Self {
        init();
        let (video_tx, video_rx) = mpsc::channel();
        let pending = Arc::new(AtomicUsize::new(0));
        let bitrate = Arc::new(AtomicU32::new(config.bitrate_kbps));
        let stop = Arc::new(AtomicBool::new(false));
        let stats = Arc::new(Mutex::new(OutputStats { state: "starting".into(), ..Default::default() }));
        let (replay_tx, replay_rx) = mpsc::channel();
        let (c, p, b, s, st) = (config, pending.clone(), bitrate.clone(), stop.clone(), stats.clone());
        let thread = std::thread::Builder::new()
            .name("output".into())
            .spawn(move || {
                if let Target::Replay { seconds } = c.target {
                    run_replay(c, seconds, video_rx, audio_rx, replay_rx, p, s, st)
                } else if c.target == Target::VirtualCam {
                    crate::virtualcam::run(c, video_rx, audio_rx, p, s, st)
                } else {
                    run(c, video_rx, audio_rx, stems_rx, p, b, s, st)
                }
            })
            .ok();
        Self { replay_tx, video_tx: Some(video_tx), pending, bitrate, stop, stats, thread }
    }

    /// Replay buffer: write what's in memory to `path` (an MP4). `reply` gets the path.
    pub fn save_replay(&self, path: String, reply: Sender<Result<String, String>>) {
        if let Err(mpsc::SendError((_, reply))) = self.replay_tx.send((path, reply)) {
            let _ = reply.send(Err("The replay buffer isn't running".into()));
        }
    }

    /// Queue a frame; dropped (and counted) if the output is too far behind.
    pub fn push_video(&self, frame: Arc<Nv12Frame>) {
        if self.pending.load(Ordering::Relaxed) >= MAX_PENDING_FRAMES {
            lock(&self.stats).dropped += 1;
            return;
        }
        if let Some(tx) = &self.video_tx {
            self.pending.fetch_add(1, Ordering::Relaxed);
            let _ = tx.send(frame);
        }
    }

    pub fn set_bitrate(&self, kbps: u32) {
        self.bitrate.store(kbps, Ordering::Relaxed);
    }

    pub fn stats(&self) -> OutputStats {
        lock(&self.stats).clone()
    }

    /// True once the thread gave up (a file that couldn't be written).
    pub fn has_ended(&self) -> bool {
        self.thread.as_ref().is_none_or(|t| t.is_finished())
    }

    /// Stop and wait for the file to be finished / the connection closed.
    pub fn stop(mut self) -> Result<(), String> {
        self.stop.store(true, Ordering::Relaxed);
        self.video_tx = None; // wakes the thread
        match self.thread.take() {
            Some(t) => t.join().unwrap_or(Err("The output thread crashed".into())),
            None => Ok(()),
        }
    }
}

fn run(
    cfg: OutputConfig,
    video_rx: Receiver<Arc<Nv12Frame>>,
    audio_rx: Receiver<Arc<MixBlock>>,
    stems_rx: Option<Receiver<Arc<StemBlock>>>,
    pending: Arc<AtomicUsize>,
    bitrate: Arc<AtomicU32>,
    stop: Arc<AtomicBool>,
    stats: Arc<Mutex<OutputStats>>,
) -> Result<(), String> {
    let started = Instant::now();
    let mut reconnects = 0u32;
    let live_state = if cfg.is_stream() { "live" } else { "recording" };
    // Recordings in parts: the config's path is part 1; each new part gets its own file.
    let mut cfg = cfg;
    let base_path = match &cfg.target {
        Target::File { path, .. } => Some(path.clone()),
        _ => None,
    };
    let mut part = 1u32;
    if let Some(p) = &base_path {
        let mut s = lock(&stats);
        s.path = Some(p.clone());
        s.parts = vec![p.clone()];
    }

    'sessions: loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        {
            let mut s = lock(&stats);
            s.state = if reconnects == 0 { if cfg.is_stream() { "connecting" } else { "starting" } } else { "reconnecting" }.into();
        }

        let mut session = match Session::open(&cfg) {
            Ok(s) => s,
            Err(e) => {
                let mut s = lock(&stats);
                s.error = Some(e.clone());
                if !cfg.is_stream() {
                    s.state = "error".into();
                    return Err(e);
                }
                s.state = "reconnecting".into();
                drop(s);
                // Keep draining so nothing piles up while we wait to retry.
                let until = Instant::now() + RECONNECT_EVERY;
                while Instant::now() < until && !stop.load(Ordering::Relaxed) {
                    while video_rx.try_recv().is_ok() {
                        pending.fetch_sub(1, Ordering::Relaxed);
                    }
                    while audio_rx.try_recv().is_ok() {}
                    if let Some(rx) = &stems_rx {
                        while rx.try_recv().is_ok() {}
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                reconnects += 1;
                lock(&stats).reconnects = reconnects;
                continue 'sessions;
            }
        };
        {
            let mut s = lock(&stats);
            s.state = live_state.into();
            s.encoder = session.encoder_name();
            s.error = None;
        }

        let mut window_start = Instant::now();
        let mut window_bytes = 0u64;
        let mut window_tracks = session.track_bytes.clone();
        let mut part_started = Instant::now();
        let result: Result<(), String> = loop {
            match video_rx.recv_timeout(Duration::from_millis(10)) {
                Ok(frame) => {
                    pending.fetch_sub(1, Ordering::Relaxed);
                    // Time for the next part: finish this file and carry on in a new one.
                    if cfg.segment_seconds > 0 && base_path.is_some() && part_started.elapsed() >= Duration::from_secs(u64::from(cfg.segment_seconds)) {
                        part += 1;
                        let next = part_path(base_path.as_deref().unwrap_or_default(), part);
                        if let Target::File { path, .. } = &mut cfg.target {
                            *path = next.clone();
                        }
                        let finished = std::mem::replace(&mut session, match Session::open(&cfg) {
                            Ok(s) => s,
                            Err(e) => break Err(e),
                        });
                        if let Err(e) = finished.finish() {
                            lock(&stats).error = Some(e);
                        }
                        part_started = Instant::now();
                        window_bytes = 0;
                        window_tracks = session.track_bytes.clone();
                        let mut s = lock(&stats);
                        s.path = Some(next.clone());
                        s.parts.push(next);
                    }
                    session.set_bitrate(bitrate.load(Ordering::Relaxed));
                    if let Err(e) = session.video(&frame) {
                        break Err(e);
                    }
                    lock(&stats).frames += 1;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break Ok(()),
            }
            let mut audio_err = None;
            while let Ok(block) = audio_rx.try_recv() {
                let stems = stems_rx.as_ref().and_then(|rx| rx.try_recv().ok());
                if let Err(e) = session.audio(&block, stems.as_deref()) {
                    audio_err = Some(e);
                    break;
                }
            }
            if let Some(e) = audio_err {
                break Err(e);
            }

            let elapsed = window_start.elapsed();
            if elapsed >= Duration::from_secs(1) {
                let mut s = lock(&stats);
                s.kbps = (session.bytes - window_bytes) as f64 * 8.0 / 1000.0 / elapsed.as_secs_f64();
                s.track_kbps = if session.track_bytes.len() > 1 {
                    session.track_bytes.iter().zip(&window_tracks).map(|(now, before)| now.saturating_sub(*before) as f64 * 8.0 / 1000.0 / elapsed.as_secs_f64()).collect()
                } else {
                    Vec::new()
                };
                window_tracks = session.track_bytes.clone();
                s.seconds = started.elapsed().as_secs_f64();
                window_bytes = session.bytes;
                window_start = Instant::now();
            }
        };

        match result {
            Ok(()) => {
                // Stopped normally: finish the file / close the stream cleanly.
                let r = session.finish();
                let mut s = lock(&stats);
                s.state = "stopped".into();
                if let Err(e) = &r {
                    s.error = Some(e.clone());
                }
                return r;
            }
            Err(e) => {
                let _ = session.finish();
                let mut s = lock(&stats);
                s.error = Some(e.clone());
                if !cfg.is_stream() {
                    s.state = "error".into();
                    return Err(e);
                }
                s.state = "reconnecting".into();
                drop(s);
                std::thread::sleep(Duration::from_secs(1));
                reconnects += 1;
                lock(&stats).reconnects = reconnects;
            }
        }
    }
    lock(&stats).state = "stopped".into();
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Replay buffer
// ---------------------------------------------------------------------------------------------

/// One encoded packet kept in memory. `stream`: 0 = video, 1.. = audio tracks.
struct Kept {
    stream: usize,
    packet: Packet,
    /// Seconds since the buffer started (from the packet's pts).
    at: f64,
    key: bool,
}

#[allow(clippy::too_many_arguments)]
fn run_replay(
    cfg: OutputConfig,
    seconds: u32,
    video_rx: Receiver<Arc<Nv12Frame>>,
    audio_rx: Receiver<Arc<MixBlock>>,
    save_rx: Receiver<ReplaySave>,
    pending: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    stats: Arc<Mutex<OutputStats>>,
) -> Result<(), String> {
    // MP4 wants codec headers up front.
    let mut video = open_video_any(&cfg, true).map_err(|e| {
        let mut s = lock(&stats);
        s.state = "error".into();
        s.error = Some(e.clone());
        e
    })?;
    let mut audio = Vec::new();
    for &track in &cfg.tracks {
        audio.push(open_audio(track, cfg.audio_bitrate_kbps, true)?);
    }
    let mut frame = frame::Video::new(format::Pixel::NV12, cfg.width, cfg.height);
    let audio_tb = Rational::new(1, SAMPLE_RATE as i32);
    let keep = f64::from(seconds.clamp(5, 600));
    let mut kept: VecDeque<Kept> = VecDeque::new();
    let mut bytes = 0usize;
    let mut first_index: Option<u64> = None;
    let started = Instant::now();
    {
        let mut s = lock(&stats);
        s.state = "buffering".into();
        s.encoder = format!("{} {}", display_name(video.id), codec_label(video.codec));
    }

    let drain = |enc: &mut dyn FnMut(&mut Packet) -> bool, stream: usize, tb: Rational, kept: &mut VecDeque<Kept>, bytes: &mut usize| {
        let mut pkt = Packet::empty();
        while enc(&mut pkt) {
            let at = pkt.pts().unwrap_or(0) as f64 * f64::from(tb.numerator()) / f64::from(tb.denominator());
            *bytes += pkt.size();
            kept.push_back(Kept { stream, key: pkt.is_key(), packet: pkt.clone(), at });
        }
    };

    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        match video_rx.recv_timeout(Duration::from_millis(10)) {
            Ok(f) => {
                pending.fetch_sub(1, Ordering::Relaxed);
                let first = *first_index.get_or_insert(f.index);
                let (w, h) = (frame.width() as usize, frame.height() as usize);
                for (plane, src, rows, row_bytes) in [(0, &f.y, h, w), (1, &f.uv, h / 2, w)] {
                    let stride = frame.stride(plane);
                    let dst = frame.data_mut(plane);
                    for r in 0..rows {
                        dst[r * stride..r * stride + row_bytes].copy_from_slice(&src[r * row_bytes..(r + 1) * row_bytes]);
                    }
                }
                frame.set_pts(Some((f.index - first) as i64));
                if video.enc.send_frame(&frame).is_ok() {
                    let tb = video.time_base;
                    drain(&mut |p| video.enc.receive_packet(p).is_ok(), 0, tb, &mut kept, &mut bytes);
                }
                lock(&stats).frames += 1;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        while let Ok(block) = audio_rx.try_recv() {
            if first_index.is_none() {
                continue; // audio starts with the first video frame
            }
            for (i, a) in audio.iter_mut().enumerate() {
                let samples = &block[a.track.min(TRACKS - 1)];
                a.pending.extend(samples.chunks_exact(2).map(|s| (s[0].clamp(-1.0, 1.0), s[1].clamp(-1.0, 1.0))));
                while a.pending.len() >= a.frame_size {
                    let n = a.frame_size;
                    let mut fr = frame::Audio::new(format::Sample::F32(format::sample::Type::Planar), n, ff::ChannelLayout::STEREO);
                    fr.set_rate(SAMPLE_RATE);
                    for (k, (l, r)) in a.pending.drain(..n).enumerate() {
                        fr.plane_mut::<f32>(0)[k] = l;
                        fr.plane_mut::<f32>(1)[k] = r;
                    }
                    fr.set_pts(Some(a.pts));
                    a.pts += n as i64;
                    if a.enc.send_frame(&fr).is_ok() {
                        let enc = &mut a.enc;
                        drain(&mut |p| enc.receive_packet(p).is_ok(), i + 1, audio_tb, &mut kept, &mut bytes);
                    }
                }
            }
        }
        // Forget what's older than we keep (plus a little, to start on a keyframe).
        let newest = kept.back().map_or(0.0, |k| k.at);
        while kept.front().is_some_and(|k| k.at < newest - keep - 4.0) {
            if let Some(k) = kept.pop_front() {
                bytes = bytes.saturating_sub(k.packet.size());
            }
        }
        {
            let mut s = lock(&stats);
            s.seconds = started.elapsed().as_secs_f64().min(keep);
            s.kbps = bytes as f64 / 1024.0 / 1024.0; // buffer size in MB, for the stats panel
        }
        while let Ok((path, reply)) = save_rx.try_recv() {
            let r = write_replay(&path, &kept, keep, &video, &audio, audio_tb);
            if let Err(e) = &r {
                lock(&stats).error = Some(e.clone());
            }
            let _ = reply.send(r.map(|()| path));
        }
    }
    lock(&stats).state = "stopped".into();
    Ok(())
}

/// Write the last `keep` seconds (from a video keyframe) to an MP4.
fn write_replay(path: &str, kept: &VecDeque<Kept>, keep: f64, video: &VideoEnc, audio: &[AudioEnc], audio_tb: Rational) -> Result<(), String> {
    let newest = kept.iter().rev().find(|k| k.stream == 0).map(|k| k.at).ok_or("Nothing recorded yet")?;
    // Start on the last video keyframe at or before the window, so the clip is at least `keep`
    // seconds long (or as much as there is so far).
    let start = kept
        .iter()
        .filter(|k| k.stream == 0 && k.key && k.at <= newest - keep)
        .map(|k| k.at)
        .last()
        .or_else(|| kept.iter().find(|k| k.stream == 0 && k.key).map(|k| k.at))
        .ok_or("Nothing recorded yet")?;
    if let Some(parent) = std::path::Path::new(path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut octx = format::output_as(&path, "mp4").map_err(|e| format!("Couldn't create the file: {e}"))?;
    let mut tbs = Vec::new();
    {
        let mut st = octx.add_stream(encoder::find_by_name(video.ff)).map_err(|e| e.to_string())?;
        st.set_parameters(&video.enc);
        st.set_time_base(video.time_base);
        hvc1_tag(&mut st, video.codec, "mp4");
        tbs.push(video.time_base);
    }
    for a in audio {
        let mut st = octx.add_stream(encoder::find(codec::Id::AAC)).map_err(|e| e.to_string())?;
        st.set_parameters(&a.enc);
        st.set_time_base(audio_tb);
        tbs.push(audio_tb);
    }
    octx.write_header().map_err(|e| format!("Couldn't write the file: {e}"))?;
    // Every stream starts at zero from `start`.
    let offset = |tb: Rational| (start * f64::from(tb.denominator()) / f64::from(tb.numerator())).round() as i64;
    for k in kept.iter().filter(|k| k.at >= start - 0.0001) {
        let src_tb = tbs[k.stream];
        let mut pkt = k.packet.clone();
        let off = offset(src_tb);
        pkt.set_pts(pkt.pts().map(|t| t - off));
        pkt.set_dts(pkt.dts().map(|t| t - off));
        pkt.set_stream(k.stream);
        let dst_tb = octx.stream(k.stream).map_or(src_tb, |s| s.time_base());
        pkt.rescale_ts(src_tb, dst_tb);
        pkt.write_interleaved(&mut octx).map_err(|e| format!("Write failed: {e}"))?;
    }
    octx.write_trailer().map_err(|e| format!("Couldn't finish the file: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Editable recording: the file holds the mix, then one named track per strip, and each
    /// strip's track carries only that strip's sound.
    #[test]
    fn stems_become_named_audio_tracks() {
        init();
        let path = std::env::temp_dir().join("metrr_stems_test.mkv");
        let _ = std::fs::remove_file(&path);
        let cfg = OutputConfig {
            target: Target::File { path: path.to_string_lossy().into(), container: "matroska".into() },
            width: 320,
            height: 180,
            fps: 30,
            encoder: "x264".into(),
            bitrate_kbps: 800,
            audio_bitrate_kbps: 128,
            tracks: vec![0],
            stems: vec![("mic".into(), "Mic".into()), ("music".into(), "Music".into())],
            codec: "h264".into(),
            segment_seconds: 0,
            renditions: Vec::new(), vertical_size: (0, 0), keyint_sec: 0, b_frames: None, preset: String::new(), profile: String::new(),
        };
        let (atx, arx) = mpsc::channel();
        let (stx, srx) = mpsc::channel();
        let out = Output::start(cfg, arx, Some(srx));
        let n = crate::audio::BLOCK_SAMPLES;
        for i in 0..60u64 {
            out.push_video(Arc::new(Nv12Frame { index: i, canvas: 0, y: vec![128; 320 * 180], uv: vec![128; 320 * 90] }));
            std::thread::sleep(Duration::from_millis(5));
            for _ in 0..3 {
                // Mic: a tone; music: nothing (as if it made no sound).
                let tone: Vec<f32> = (0..n).map(|k| ((k / 2) as f32 * 0.06).sin() * 0.5).collect();
                stx.send(Arc::new(vec![("mic".to_string(), tone.clone())])).unwrap();
                let mut mix: MixBlock = std::array::from_fn(|_| vec![0.0; n]);
                mix[0] = tone;
                atx.send(Arc::new(mix)).unwrap();
            }
        }
        std::thread::sleep(Duration::from_millis(200));
        out.stop().unwrap();

        let ictx = format::input(&path).unwrap();
        let audio: Vec<(String, usize)> = ictx
            .streams()
            .filter(|s| s.parameters().medium() == ff::media::Type::Audio)
            .map(|s| (s.metadata().get("title").unwrap_or("").to_string(), s.index()))
            .collect();
        let titles: Vec<&str> = audio.iter().map(|(t, _)| t.as_str()).collect();
        assert_eq!(titles, vec!["Mix: Track 1", "Mic", "Music"]);
    }

    fn feed(out: &Output, frames: u64, sleep_ms: u64) {
        let n = crate::audio::BLOCK_SAMPLES;
        for i in 0..frames {
            out.push_video(Arc::new(Nv12Frame { index: i, canvas: 0, y: vec![(i % 200) as u8 + 20; 320 * 180], uv: vec![128; 320 * 90] }));
            let _ = n;
            std::thread::sleep(Duration::from_millis(sleep_ms));
        }
    }

    fn small(target: Target, codec: &str, segment_seconds: u32) -> OutputConfig {
        OutputConfig { target, width: 320, height: 180, fps: 30, encoder: "auto".into(), bitrate_kbps: 800, audio_bitrate_kbps: 128, tracks: vec![0], stems: vec![], codec: codec.into(), segment_seconds, renditions: Vec::new(), vertical_size: (0, 0), keyint_sec: 0, b_frames: None, preset: String::new(), profile: String::new() }
    }

    /// Video duration (seconds) and frame count of a file.
    fn probe(path: &str) -> (f64, usize) {
        let mut ictx = format::input(&path).unwrap();
        let (idx, tb) = {
            let v = ictx.streams().best(ff::media::Type::Video).unwrap();
            (v.index(), v.time_base())
        };
        let mut n = 0usize;
        let mut last = 0i64;
        for (st, pkt) in ictx.packets() {
            if st.index() == idx {
                n += 1;
                last = last.max(pkt.pts().unwrap_or(0));
            }
        }
        (last as f64 * f64::from(tb.numerator()) / f64::from(tb.denominator()), n)
    }

    #[test]
    fn part_paths_number_the_files() {
        assert_eq!(part_path("C:/V/Stream.mkv", 1), "C:/V/Stream.mkv");
        assert!(part_path("C:/V/Stream.mkv", 3).ends_with("Stream (part 3).mkv"));
    }

    /// A long recording split into parts: every part is a complete, playable file.
    #[test]
    fn recordings_split_into_parts() {
        init();
        let base = std::env::temp_dir().join("metrr_parts_test.mp4");
        for p in 1..6 {
            let _ = std::fs::remove_file(part_path(&base.to_string_lossy(), p));
        }
        let (_atx, arx) = mpsc::channel();
        let out = Output::start(small(Target::File { path: base.to_string_lossy().into(), container: "mp4".into() }, "h264", 1), arx, None);
        // ~4 s of frames with a part every second. Hardware encoders (NVENC…) take a moment to
        // open each new part, so wait until every frame is written before counting.
        feed(&out, 120, 33);
        let deadline = Instant::now() + Duration::from_secs(20);
        while out.stats().frames + out.stats().dropped < 120 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        let parts = out.stats().parts;
        out.stop().unwrap();
        assert!(parts.len() >= 3, "parts: {parts:?}");
        let mut total = 0;
        for p in &parts {
            let (_, frames) = probe(p);
            assert!(frames > 0, "{p} has no video");
            total += frames;
        }
        assert!(total >= 110, "no frames lost between parts ({total})");
    }

    /// The replay buffer keeps the last N seconds and writes them, from a keyframe, to an MP4.
    #[test]
    fn replay_buffer_saves_the_last_seconds() {
        init();
        let path = std::env::temp_dir().join("metrr_replay_test.mp4");
        let _ = std::fs::remove_file(&path);
        let (atx, arx) = mpsc::channel();
        let out = Output::start(small(Target::Replay { seconds: 5 }, "h264", 0), arx, None);
        // Hardware encoders (NVENC…) take a moment to open: start once the buffer is running.
        let ready = Instant::now() + Duration::from_secs(20);
        while out.stats().state != "buffering" && Instant::now() < ready {
            std::thread::sleep(Duration::from_millis(20));
        }
        let n = crate::audio::BLOCK_SAMPLES;
        for i in 0..360u64 {
            // 12 s at 30 fps, as fast as it encodes
            out.push_video(Arc::new(Nv12Frame { index: i, canvas: 0, y: vec![(i % 200) as u8 + 20; 320 * 180], uv: vec![128; 320 * 90] }));
            for _ in 0..2 {
                atx.send(Arc::new(std::array::from_fn(|_| vec![0.1f32; n]))).unwrap();
            }
            std::thread::sleep(Duration::from_millis(4)); // don't outrun the encoder (frames would drop)
        }
        std::thread::sleep(Duration::from_millis(400));
        let (tx, rx) = mpsc::channel();
        out.save_replay(path.to_string_lossy().into(), tx);
        let saved = rx.recv_timeout(Duration::from_secs(10)).unwrap().unwrap();
        let out_dropped = out.stats().dropped;
        out.stop().unwrap();
        let (dur, frames) = probe(&saved);
        // at least 5 s, from a keyframe (every 2 s): 5 to 7 s
        assert!((4.9..=7.1).contains(&dur), "duration {dur}");
        assert!((148..=215).contains(&frames), "frames {frames}");
        assert!(out_dropped < 30, "dropped {out_dropped}"); // a busy PC may drop a few; the clip is still whole
        let ictx = format::input(&saved).unwrap();
        assert_eq!(ictx.streams().filter(|s| s.parameters().medium() == ff::media::Type::Audio).count(), 1);
    }

    /// HEVC recordings (when this FFmpeg has an HEVC encoder that works here).
    /// FFmpeg 8 (libavformat 62) muxes several video tracks into one FLV (Enhanced RTMP v2).
    pub(crate) fn multitrack_flv_supported() -> bool {
        (format::version() >> 16) >= 62
    }

    /// A source recorded only while it's on the program: frames stop and start again, and the
    /// file's timestamps keep the gap so it still lines up with the recording.
    #[test]
    fn gaps_in_a_source_recording_keep_their_time() {
        init();
        let path = std::env::temp_dir().join("metrr_gap_test.mkv");
        let _ = std::fs::remove_file(&path);
        let mut cfg = small(Target::File { path: path.to_string_lossy().into(), container: "matroska".into() }, "h264", 0);
        cfg.encoder = "x264".into();
        cfg.tracks = Vec::new();
        let (_atx, arx) = mpsc::channel();
        let out = Output::start(cfg, arx, None);
        let frame = |i: u64| Arc::new(Nv12Frame { index: i, canvas: 0, y: vec![(i % 200) as u8; 320 * 180], uv: vec![128; 320 * 90] });
        // On for 1 s, off for 2 s (no frames), on again for 1 s. 30 fps.
        for i in (0..30u64).chain(90..120) {
            out.push_video(frame(i));
            std::thread::sleep(Duration::from_millis(3));
        }
        let t0 = Instant::now();
        while out.stats().frames + out.stats().dropped < 60 && t0.elapsed() < Duration::from_secs(20) {
            std::thread::sleep(Duration::from_millis(50));
        }
        out.stop().unwrap();
        let mut ictx = format::input(&path).unwrap();
        let v = ictx.streams().best(ff::media::Type::Video).unwrap();
        let (vi, tb) = (v.index(), v.time_base());
        let mut times: Vec<f64> = ictx.packets().filter(|(s, _)| s.index() == vi).filter_map(|(_, p)| p.pts()).map(|t| t as f64 * f64::from(tb)).collect();
        times.sort_by(|a, b| a.partial_cmp(b).unwrap());
        assert!(times.len() >= 55, "{} frames", times.len());
        let biggest_gap = times.windows(2).map(|w| w[1] - w[0]).fold(0.0, f64::max);
        assert!((1.9..2.2).contains(&biggest_gap), "the 2 s gap is kept: {biggest_gap}");
        assert!((3.9..4.0).contains(times.last().unwrap()), "last frame at ~3.97 s: {:?}", times.last());
    }

    /// A stream sent smaller than the canvas (1440p canvas, 1080p stream): one scaled track.
    #[test]
    fn a_stream_can_be_smaller_than_the_canvas() {
        init();
        let path = std::env::temp_dir().join("metrr_scaled_stream_test.flv");
        let _ = std::fs::remove_file(&path);
        let mut cfg = small(Target::File { path: path.to_string_lossy().into(), container: "flv".into() }, "h264", 0);
        cfg.encoder = "x264".into();
        cfg.renditions = vec![Rendition { canvas: 0, width: 160, height: 90, fps: 30, bitrate_kbps: 300, keyint_sec: 2, b_frames: 2, encoder: String::new(), preset: String::new(), profile: String::new() }];
        let (atx, arx) = mpsc::channel();
        let out = Output::start(cfg, arx, None);
        out.set_bitrate(250); // adaptive bitrate still works on a scaled stream
        for i in 0..45u64 {
            out.push_video(Arc::new(Nv12Frame { index: i, canvas: 0, y: vec![(i * 4) as u8; 320 * 180], uv: vec![128; 320 * 90] }));
            let _ = atx.send(Arc::new(std::array::from_fn(|_| vec![0.0f32; 1600 * 2])));
            std::thread::sleep(Duration::from_millis(5));
        }
        let t0 = Instant::now();
        while out.stats().frames + out.stats().dropped < 45 && t0.elapsed() < Duration::from_secs(20) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!out.stats().encoder.contains("tracks"), "{}", out.stats().encoder);
        out.stop().unwrap();
        let ictx = format::input(&path).unwrap();
        let v = ictx.streams().best(ff::media::Type::Video).unwrap();
        let p = unsafe { &*v.parameters().as_ptr() };
        assert_eq!((p.width, p.height), (160, 90));
    }

    /// Enhanced Broadcasting: one stream, several video tracks from two canvases, each at its own
    /// size and frame rate, in one FLV. Written to a file here; a stream is the same bytes.
    #[test]
    fn multitrack_flv_has_every_track() {
        init();
        if !multitrack_flv_supported() {
            eprintln!("FFmpeg {} can't write multitrack FLV: skipped", format::version() >> 16);
            return;
        }
        let path = std::env::temp_dir().join("metrr_multitrack_test.flv");
        let _ = std::fs::remove_file(&path);
        let mut cfg = small(Target::File { path: path.to_string_lossy().into(), container: "flv".into() }, "h264", 0);
        cfg.encoder = "x264".into();
        cfg.vertical_size = (108, 192);
        let r = |canvas: u8, width: u32, height: u32, fps: u32, kbps: u32| Rendition { canvas, width, height, fps, bitrate_kbps: kbps, keyint_sec: 2, b_frames: 0, encoder: String::new(), preset: "p5".into(), profile: "high".into() };
        cfg.renditions = vec![r(0, 320, 180, 30, 800), r(0, 160, 90, 15, 300), r(1, 108, 192, 30, 400)];
        let (atx, arx) = mpsc::channel();
        let out = Output::start(cfg, arx, None);
        for i in 0..60u64 {
            // The vertical frame of a tick can come before the main one: it waits for time zero.
            out.push_video(Arc::new(Nv12Frame { index: i, canvas: 1, y: vec![(i % 200) as u8 + 30; 108 * 192], uv: vec![128; 108 * 96] }));
            out.push_video(Arc::new(Nv12Frame { index: i, canvas: 0, y: vec![(i % 200) as u8 + 20; 320 * 180], uv: vec![128; 320 * 90] }));
            let _ = atx.send(Arc::new(std::array::from_fn(|_| vec![0.0f32; 1600 * 2])));
            std::thread::sleep(Duration::from_millis(5));
        }
        let t0 = Instant::now();
        while out.stats().frames < 120 && t0.elapsed() < Duration::from_secs(20) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(out.stats().encoder.contains("3 tracks"), "{}", out.stats().encoder);
        out.stop().unwrap();

        let mut ictx = format::input(&path).unwrap();
        let videos: Vec<(usize, u32, u32)> = ictx
            .streams()
            .filter(|s| s.parameters().medium() == ff::media::Type::Video)
            .map(|s| {
                let p = unsafe { &*s.parameters().as_ptr() };
                (s.index(), p.width as u32, p.height as u32)
            })
            .collect();
        let mut sizes: Vec<(u32, u32)> = videos.iter().map(|v| (v.1, v.2)).collect();
        sizes.sort_unstable();
        assert_eq!(sizes, vec![(108, 192), (160, 90), (320, 180)], "every track is in the file");
        let mut counts = std::collections::HashMap::new();
        for (st, _) in ictx.packets() {
            *counts.entry(st.index()).or_insert(0usize) += 1;
        }
        let count_of = |w: u32| videos.iter().find(|v| v.1 == w).map_or(0, |v| counts.get(&v.0).copied().unwrap_or(0));
        // A busy test machine may drop a few frames (the output falls behind): most must be there,
        // and the half-rate track must have about half as many as the full-rate one.
        let (full, half) = (count_of(320), count_of(160));
        assert!(full >= 40, "main 30 fps: {full}");
        assert!(half * 2 >= full.saturating_sub(4) && half * 2 <= full + 4, "half rate: {half} vs {full}");
        assert!(count_of(108) >= 40, "vertical: {}", count_of(108));
    }

    #[test]
    fn hevc_recordings_play() {
        init();
        if !list_encoders().iter().any(|e| e.codec == "hevc" && e.available) {
            eprintln!("no HEVC encoder in this build: skipped");
            return;
        }
        let path = std::env::temp_dir().join("metrr_hevc_test.mp4");
        let _ = std::fs::remove_file(&path);
        let (_atx, arx) = mpsc::channel();
        let out = Output::start(small(Target::File { path: path.to_string_lossy().into(), container: "mp4".into() }, "hevc", 0), arx, None);
        feed(&out, 30, 5);
        std::thread::sleep(Duration::from_millis(200));
        assert!(out.stats().encoder.contains("HEVC"));
        out.stop().unwrap();
        let ictx = format::input(&path).unwrap();
        let v = ictx.streams().best(ff::media::Type::Video).unwrap();
        assert_eq!(v.parameters().id(), codec::Id::HEVC);
        assert!(probe(&path.to_string_lossy()).1 >= 25);
    }
}
