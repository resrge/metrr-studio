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
}

impl OutputConfig {
    fn is_stream(&self) -> bool {
        matches!(self.target, Target::Stream { .. })
    }
}

// ---------------------------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct EncoderInfo {
    pub id: &'static str,
    pub name: &'static str,
    pub available: bool,
}

const VIDEO_ENCODERS: [(&str, &str, &str); 4] = [
    ("nvenc", "h264_nvenc", "NVIDIA NVENC"),
    ("amf", "h264_amf", "AMD AMF"),
    ("qsv", "h264_qsv", "Intel QuickSync"),
    ("x264", "libx264", "x264 (software)"),
];

fn ff_name(id: &str) -> Option<&'static str> {
    VIDEO_ENCODERS.iter().find(|e| e.0 == id).map(|e| e.1)
}

fn display_name(id: &str) -> &'static str {
    VIDEO_ENCODERS.iter().find(|e| e.0 == id).map_or("Unknown", |e| e.2)
}

/// Settings for one hardware/software encoder. CBR for streams (what platforms expect),
/// quality-leaning VBR at the same average for recordings.
fn encoder_options(id: &str, stream: bool) -> Dictionary<'static> {
    let mut o = Dictionary::new();
    match id {
        "nvenc" => {
            o.set("preset", "p5");
            o.set("tune", "hq");
            o.set("rc", if stream { "cbr" } else { "vbr" });
            o.set("profile", "high");
        }
        "amf" => {
            o.set("usage", "transcoding");
            o.set("quality", "quality");
            o.set("rc", if stream { "cbr" } else { "vbr_peak" });
            o.set("profile", "high");
        }
        "qsv" => {
            o.set("preset", "medium");
            o.set("profile", "high");
        }
        _ => {
            o.set("preset", "veryfast");
            o.set("profile", "high");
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
    time_base: Rational,
}

fn open_video(id: &'static str, cfg: &OutputConfig, global_header: bool) -> Result<VideoEnc, String> {
    let name = ff_name(id).ok_or("Unknown encoder")?;
    let codec = encoder::find_by_name(name).ok_or_else(|| format!("{} isn't included in this FFmpeg", display_name(id)))?;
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
    v.set_gop(cfg.fps * 2); // keyframe every 2 s (what Twitch/YouTube want)
    v.set_max_b_frames(2);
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
        .open_with(encoder_options(id, cfg.is_stream()))
        .map_err(|e| format!("{} couldn't start: {e}", display_name(id)))?;
    Ok(VideoEnc { enc, id, time_base: Rational::new(1, fps) })
}

/// Open the configured encoder, or the first one that works when set to "auto".
fn open_video_any(cfg: &OutputConfig, global_header: bool) -> Result<VideoEnc, String> {
    let ids: Vec<&'static str> = if cfg.encoder == "auto" {
        VIDEO_ENCODERS.iter().map(|e| e.0).collect()
    } else {
        VIDEO_ENCODERS.iter().map(|e| e.0).filter(|id| *id == cfg.encoder).collect()
    };
    let mut last_err = "No video encoder available".to_string();
    for id in ids {
        match open_video(id, cfg, global_header) {
            Ok(v) => return Ok(v),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

/// Which encoders actually start on this PC (probed once with a tiny frame size).
pub fn list_encoders() -> Vec<EncoderInfo> {
    static CACHE: OnceLock<Vec<EncoderInfo>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            init();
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
            };
            VIDEO_ENCODERS
                .iter()
                .map(|(id, _, name)| EncoderInfo { id, name, available: open_video(id, &probe, false).is_ok() })
                .collect()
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

// ---------------------------------------------------------------------------------------------
// A session: one open file or one connection
// ---------------------------------------------------------------------------------------------

pub struct Nv12Frame {
    /// Render tick number; consecutive frames have consecutive indexes (gaps = skipped ticks).
    pub index: u64,
    pub y: Vec<u8>,
    pub uv: Vec<u8>,
}

struct Session {
    octx: format::context::Output,
    video: VideoEnc,
    video_stream: usize,
    audio: Vec<AudioEnc>,
    first_index: Option<u64>,
    bitrate_kbps: u32,
    frame: frame::Video,
    bytes: u64,
}

impl Session {
    fn open(cfg: &OutputConfig) -> Result<Self, String> {
        let (dest, container) = match &cfg.target {
            Target::File { path, container } => (path.clone(), container.clone()),
            Target::Stream { url } => (url.clone(), "flv".to_string()),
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

        let video = open_video_any(cfg, global_header)?;
        let video_stream = {
            let mut st = octx.add_stream(encoder::find_by_name(ff_name(video.id).unwrap_or("libx264"))).map_err(|e| e.to_string())?;
            st.set_parameters(&video.enc);
            st.set_time_base(video.time_base);
            st.index()
        };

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

        octx.write_header().map_err(|e| {
            if cfg.is_stream() {
                format!("The server refused the stream (check the stream key): {e}")
            } else {
                format!("Couldn't write the file: {e}")
            }
        })?;

        let frame = frame::Video::new(format::Pixel::NV12, cfg.width, cfg.height);
        Ok(Self { octx, video, video_stream, audio, first_index: None, bitrate_kbps: cfg.bitrate_kbps, frame, bytes: 0 })
    }

    fn encoder_name(&self) -> &'static str {
        display_name(self.video.id)
    }

    /// Change the video bitrate on the fly (picked up by the encoder on the next frame).
    fn set_bitrate(&mut self, kbps: u32) {
        if kbps == self.bitrate_kbps || kbps == 0 {
            return;
        }
        self.bitrate_kbps = kbps;
        let b = i64::from(kbps) * 1000;
        unsafe {
            let ctx = self.video.enc.as_mut_ptr();
            (*ctx).bit_rate = b;
            (*ctx).rc_max_rate = b;
            (*ctx).rc_buffer_size = b as i32;
        }
    }

    fn write_packets_video(&mut self) -> Result<(), String> {
        let mut pkt = Packet::empty();
        while self.video.enc.receive_packet(&mut pkt).is_ok() {
            let tb = self.octx.stream(self.video_stream).map(|s| s.time_base()).unwrap_or(self.video.time_base);
            pkt.set_stream(self.video_stream);
            pkt.rescale_ts(self.video.time_base, tb);
            self.bytes += pkt.size() as u64;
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

    fn video(&mut self, f: &Nv12Frame) -> Result<(), String> {
        let first = *self.first_index.get_or_insert(f.index);
        let (w, h) = (self.frame.width() as usize, self.frame.height() as usize);
        for (plane, src, rows, row_bytes) in [(0, &f.y, h, w), (1, &f.uv, h / 2, w)] {
            let stride = self.frame.stride(plane);
            let dst = self.frame.data_mut(plane);
            for r in 0..rows {
                dst[r * stride..r * stride + row_bytes].copy_from_slice(&src[r * row_bytes..(r + 1) * row_bytes]);
            }
        }
        self.frame.set_pts(Some((f.index - first) as i64));
        self.video.enc.send_frame(&self.frame).map_err(|e| format!("Video encoder error: {e}"))?;
        self.write_packets_video()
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
        let _ = self.video.enc.send_eof();
        let _ = self.write_packets_video();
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
}

pub struct Output {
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
        let (c, p, b, s, st) = (config, pending.clone(), bitrate.clone(), stop.clone(), stats.clone());
        let thread = std::thread::Builder::new()
            .name("output".into())
            .spawn(move || run(c, video_rx, audio_rx, stems_rx, p, b, s, st))
            .ok();
        Self { video_tx: Some(video_tx), pending, bitrate, stop, stats, thread }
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
            s.encoder = session.encoder_name().into();
            s.error = None;
        }

        let mut window_start = Instant::now();
        let mut window_bytes = 0u64;
        let result: Result<(), String> = loop {
            match video_rx.recv_timeout(Duration::from_millis(10)) {
                Ok(frame) => {
                    pending.fetch_sub(1, Ordering::Relaxed);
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
        };
        let (atx, arx) = mpsc::channel();
        let (stx, srx) = mpsc::channel();
        let out = Output::start(cfg, arx, Some(srx));
        let n = crate::audio::BLOCK_SAMPLES;
        for i in 0..60u64 {
            out.push_video(Arc::new(Nv12Frame { index: i, y: vec![128; 320 * 180], uv: vec![128; 320 * 90] }));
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
}
