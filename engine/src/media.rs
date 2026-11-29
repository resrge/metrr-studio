//! Media playback: video files, animated GIFs and stingers, decoded with FFmpeg.
//!
//! A player thread reads one file at a time (a playlist loops or stops at the end), decodes video
//! to RGBA (swscale) and audio to 48 kHz stereo f32 (swresample), and releases both on a wall
//! clock so they stay in sync: the newest due video frame goes into the source's `FrameSlot`,
//! due audio goes into a mixer feed. Playback pauses while nobody can see the source.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use ffmpeg_next as ff;
use ff::{codec, format, frame, media, software, ChannelLayout};

use crate::audio::{FeedBuffer, SAMPLE_RATE};
use crate::compositor::PixelFormat;
use crate::sources::FrameSlot;

/// Decode this far ahead of the clock at most.
const MAX_VIDEO_QUEUE: usize = 6;
const MAX_AUDIO_AHEAD: f64 = 0.5;
/// Audio is released this far ahead of its time. The mixer plays a feed first-in-first-out, so
/// a steady ~120 ms in the buffer means each sample plays right on time, with room to absorb
/// hiccups in this thread without dropouts.
const AUDIO_LEAD: f64 = 0.12;

#[derive(Clone, Debug)]
pub struct MediaOptions {
    pub paths: Vec<String>,
    pub looping: bool,
    /// Start again from the first file whenever the source becomes visible.
    pub restart_on_show: bool,
    /// Where decoded audio goes (None = silent, e.g. GIFs).
    pub audio: Option<FeedBuffer>,
}

struct Shared {
    stop: AtomicBool,
    restart: AtomicBool,
    finished: AtomicBool,
    /// Current file's duration in milliseconds (0 = unknown).
    duration_ms: AtomicU64,
}

/// A running player. Dropping it stops playback.
pub struct MediaPlayer {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl MediaPlayer {
    pub fn start(options: MediaOptions, slot: Arc<FrameSlot>) -> Self {
        crate::output::init();
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            restart: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            duration_ms: AtomicU64::new(0),
        });
        let s = shared.clone();
        let thread = std::thread::Builder::new()
            .name("media".into())
            .spawn(move || player_thread(options, slot, s))
            .ok();
        Self { shared, thread }
    }

    /// Play from the start of the playlist again.
    #[allow(dead_code)]
    pub fn restart(&self) {
        self.shared.finished.store(false, Ordering::Relaxed);
        self.shared.restart.store(true, Ordering::Relaxed);
    }

    /// True when a non-looping playlist has played to the end.
    pub fn finished(&self) -> bool {
        self.shared.finished.load(Ordering::Relaxed)
    }

    pub fn duration_ms(&self) -> u64 {
        self.shared.duration_ms.load(Ordering::Relaxed)
    }
}

impl Drop for MediaPlayer {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

enum Outcome {
    Ended,
    Restart,
    Stop,
}

fn player_thread(opts: MediaOptions, slot: Arc<FrameSlot>, shared: Arc<Shared>) {
    let mut index = 0usize;
    let mut failures = 0usize;
    loop {
        if shared.stop.load(Ordering::Relaxed) {
            return;
        }
        if opts.paths.is_empty() {
            slot.set_error(Some("No media files chosen".into()));
            return;
        }
        let path = &opts.paths[index % opts.paths.len()];
        match play_file(path, &opts, &slot, &shared) {
            Ok(Outcome::Stop) => return,
            Ok(Outcome::Restart) => index = 0,
            Ok(Outcome::Ended) => {
                failures = 0;
                index += 1;
                if index >= opts.paths.len() {
                    index = 0;
                    if !opts.looping {
                        // Hold the last frame until asked to play again.
                        shared.finished.store(true, Ordering::Relaxed);
                        while !shared.restart.swap(false, Ordering::Relaxed) {
                            if shared.stop.load(Ordering::Relaxed) {
                                return;
                            }
                            std::thread::sleep(Duration::from_millis(20));
                        }
                        shared.finished.store(false, Ordering::Relaxed);
                    }
                }
            }
            Err(e) => {
                slot.set_error(Some(format!("{}: {e}", file_name(path))));
                failures += 1;
                index += 1;
                // Every file failed: wait before trying the playlist again.
                let pause = if failures >= opts.paths.len() { 2000 } else { 100 };
                for _ in 0..pause / 20 {
                    if shared.stop.load(Ordering::Relaxed) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        }
    }
}

fn file_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// Decoded frames waiting for their time.
struct Queues {
    video: VecDeque<(f64, u32, u32, Vec<u8>)>,
    audio: VecDeque<(f64, Vec<f32>)>,
}

impl Queues {
    fn audio_ahead(&self, now: f64) -> f64 {
        self.audio.back().map_or(0.0, |(t, _)| t - now)
    }
}

fn play_file(path: &str, opts: &MediaOptions, slot: &FrameSlot, shared: &Shared) -> Result<Outcome, String> {
    let mut ictx = format::input(path).map_err(|e| format!("can't open ({e})"))?;
    let duration = ictx.duration();
    shared.duration_ms.store(if duration > 0 { (duration / 1000) as u64 } else { 0 }, Ordering::Relaxed);

    let video = ictx.streams().best(media::Type::Video).map(|s| (s.index(), s.time_base(), s.parameters()));
    // WebM with transparency (VP8/VP9 + alpha_mode) needs libvpx: FFmpeg's own VP9 decoder
    // ignores the alpha channel, which would turn a transparent stinger into a black box.
    let alpha_decoder = ictx.streams().best(media::Type::Video).and_then(|s| {
        let has_alpha = s.metadata().get("alpha_mode").is_some_and(|v| v == "1");
        match (has_alpha, s.parameters().id()) {
            (true, codec::Id::VP9) => ff::decoder::find_by_name("libvpx-vp9"),
            (true, codec::Id::VP8) => ff::decoder::find_by_name("libvpx"),
            _ => None,
        }
    });
    let audio = if opts.audio.is_some() {
        ictx.streams().best(media::Type::Audio).map(|s| (s.index(), s.time_base(), s.parameters()))
    } else {
        None
    };
    if video.is_none() && audio.is_none() {
        return Err("no video or audio in this file".into());
    }

    let mut vdec = match &video {
        Some((_, _, p)) => Some(
            codec::context::Context::from_parameters(p.clone())
                .and_then(|c| match alpha_decoder {
                    Some(codec) => c.decoder().open_as(codec).and_then(|o| o.video()),
                    None => c.decoder().video(),
                })
                .map_err(|e| format!("can't decode video ({e})"))?,
        ),
        None => None,
    };
    let mut adec = match &audio {
        Some((_, _, p)) => codec::context::Context::from_parameters(p.clone()).and_then(|c| c.decoder().audio()).ok(),
        None => None,
    };

    let mut scaler: Option<(software::scaling::Context, format::Pixel, u32, u32)> = None;
    let mut resampler: Option<software::resampling::Context> = None;
    let mut q = Queues { video: VecDeque::new(), audio: VecDeque::new() };
    let mut base: Option<f64> = None; // first timestamp in the file, in seconds
    let mut clock = Clock::new();
    slot.set_error(None);

    let mut vframe = frame::Video::empty();
    let mut aframe = frame::Audio::empty();

    // Turn decoded frames into queue entries.
    let mut take_video = |dec: &mut ff::decoder::Video, tb: ff::Rational, q: &mut Queues, base: &mut Option<f64>| {
        while dec.receive_frame(&mut vframe).is_ok() {
            let ts = vframe.pts().or(vframe.timestamp()).unwrap_or(0);
            let t = ts as f64 * f64::from(tb);
            let b = *base.get_or_insert(t);
            let (w, h, fmt) = (vframe.width(), vframe.height(), vframe.format());
            if w == 0 || h == 0 {
                continue;
            }
            if scaler.as_ref().is_none_or(|(_, f, sw, sh)| *f != fmt || *sw != w || *sh != h) {
                match software::scaling::Context::get(fmt, w, h, format::Pixel::RGBA, w, h, software::scaling::Flags::BILINEAR) {
                    Ok(s) => scaler = Some((s, fmt, w, h)),
                    Err(_) => continue,
                }
            }
            let mut rgba = frame::Video::empty();
            if let Some((s, ..)) = scaler.as_mut() {
                if s.run(&vframe, &mut rgba).is_err() {
                    continue;
                }
            }
            let stride = rgba.stride(0);
            let row = w as usize * 4;
            let data = rgba.data(0);
            let mut pixels = Vec::with_capacity(row * h as usize);
            for y in 0..h as usize {
                pixels.extend_from_slice(&data[y * stride..y * stride + row]);
            }
            q.video.push_back(((t - b).max(0.0), w, h, pixels));
        }
    };
    let mut take_audio = |dec: &mut ff::decoder::Audio, tb: ff::Rational, q: &mut Queues, base: &mut Option<f64>| {
        while dec.receive_frame(&mut aframe).is_ok() {
            let ts = aframe.pts().or(aframe.timestamp()).unwrap_or(0);
            let t = ts as f64 * f64::from(tb);
            let b = *base.get_or_insert(t);
            // Some files (mono WAVs, for one) decode with an "unspecified" channel order, which the
            // resampler sees as a different layout than the one we hand it ("Input changed") and
            // refuses every frame. Normalise the frame to the plain layout for its channel count.
            let mut layout = aframe.channel_layout();
            if layout.channels() <= 0 || layout.bits() == 0 {
                layout = ChannelLayout::default(i32::from(aframe.channels()));
                aframe.set_channel_layout(layout);
            }
            if resampler.is_none() {
                resampler = software::resampling::Context::get(
                    aframe.format(),
                    layout,
                    aframe.rate(),
                    format::Sample::F32(format::sample::Type::Packed),
                    ChannelLayout::STEREO,
                    SAMPLE_RATE,
                )
                .ok();
            }
            let Some(r) = resampler.as_mut() else { continue };
            // ffmpeg-next sizes an empty output frame to the *input* sample count, which drops
            // audio whenever we upsample (44.1 kHz -> 48 kHz lost ~8%). Size it for the real
            // rate ratio plus whatever the resampler is still holding.
            let rate = u64::from(aframe.rate().max(1));
            let held = r.delay().map_or(0, |d| d.output.max(0) as u64);
            let capacity = (aframe.samples() as u64 * u64::from(SAMPLE_RATE)).div_ceil(rate) + held + 32;
            let mut out = frame::Audio::new(format::Sample::F32(format::sample::Type::Packed), capacity as usize, ChannelLayout::STEREO);
            if r.run(&aframe, &mut out).is_err() {
                continue;
            }
            let n = out.samples() * 2;
            let bytes = &out.data(0)[..n * 4];
            let samples: Vec<f32> = bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
            q.audio.push_back(((t - b).max(0.0), samples));
        }
    };

    let mut ended = false;
    let mut packets = ictx.packets();
    loop {
        // Controls.
        if shared.stop.load(Ordering::Relaxed) {
            return Ok(Outcome::Stop);
        }
        if shared.restart.swap(false, Ordering::Relaxed) {
            return Ok(Outcome::Restart);
        }
        if !slot.is_active() {
            clock.pause();
            while !slot.is_active() {
                if shared.stop.load(Ordering::Relaxed) {
                    return Ok(Outcome::Stop);
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            if opts.restart_on_show {
                return Ok(Outcome::Restart);
            }
            clock.resume();
        }

        // Decode until enough is queued.
        let now = clock.now();
        let need_more = q.video.len() < MAX_VIDEO_QUEUE && q.audio_ahead(now) < MAX_AUDIO_AHEAD
            || (vdec.is_none() && q.audio_ahead(now) < MAX_AUDIO_AHEAD)
            || (adec.is_none() && q.video.len() < MAX_VIDEO_QUEUE);
        if need_more && !ended {
            match packets.next() {
                Some((stream, packet)) => {
                    let idx = stream.index();
                    if let (Some((vi, tb, _)), Some(dec)) = (&video, vdec.as_mut()) {
                        if idx == *vi && dec.send_packet(&packet).is_ok() {
                            take_video(dec, *tb, &mut q, &mut base);
                        }
                    }
                    if let (Some((ai, tb, _)), Some(dec)) = (&audio, adec.as_mut()) {
                        if idx == *ai && dec.send_packet(&packet).is_ok() {
                            take_audio(dec, *tb, &mut q, &mut base);
                        }
                    }
                    continue;
                }
                None => {
                    ended = true;
                    if let (Some((_, tb, _)), Some(dec)) = (&video, vdec.as_mut()) {
                        let _ = dec.send_eof();
                        take_video(dec, *tb, &mut q, &mut base);
                    }
                    if let (Some((_, tb, _)), Some(dec)) = (&audio, adec.as_mut()) {
                        let _ = dec.send_eof();
                        take_audio(dec, *tb, &mut q, &mut base);
                    }
                }
            }
        }

        // Release what's due.
        let now = clock.now();
        let mut newest = None;
        while q.video.front().is_some_and(|(t, ..)| *t <= now) {
            newest = q.video.pop_front();
        }
        if let Some((_, w, h, pixels)) = newest {
            slot.write(w, h, PixelFormat::Rgba8, |dst| dst.extend_from_slice(&pixels));
        }
        if let Some(feed) = &opts.audio {
            while q.audio.front().is_some_and(|(t, _)| *t <= now + AUDIO_LEAD) {
                if let Some((_, samples)) = q.audio.pop_front() {
                    feed.lock().unwrap_or_else(|p| p.into_inner()).extend(samples);
                }
            }
        }

        if ended && q.video.is_empty() && q.audio.is_empty() {
            return Ok(Outcome::Ended);
        }
        if !need_more || ended {
            std::thread::sleep(Duration::from_millis(4));
        }
    }
}

/// Playback clock that can be paused.
struct Clock {
    start: Instant,
    paused_at: Option<Instant>,
    paused_total: Duration,
}

impl Clock {
    fn new() -> Self {
        Self { start: Instant::now(), paused_at: None, paused_total: Duration::ZERO }
    }
    fn now(&self) -> f64 {
        let end = self.paused_at.unwrap_or_else(Instant::now);
        (end - self.start).saturating_sub(self.paused_total).as_secs_f64()
    }
    fn pause(&mut self) {
        self.paused_at.get_or_insert_with(Instant::now);
    }
    fn resume(&mut self) {
        if let Some(p) = self.paused_at.take() {
            self.paused_total += p.elapsed();
        }
    }
}

/// Decode a whole (short) sound file to 48 kHz interleaved stereo f32, for the soundboard.
/// Stops at `max_seconds` so a long file can't fill memory.
pub fn decode_audio_file(path: &str, max_seconds: f64) -> Result<Vec<f32>, String> {
    crate::output::init();
    let mut ictx = format::input(path).map_err(|e| format!("can't open ({e})"))?;
    let stream = ictx.streams().best(media::Type::Audio).ok_or("no audio in this file")?;
    let index = stream.index();
    let mut dec = codec::context::Context::from_parameters(stream.parameters())
        .and_then(|c| c.decoder().audio())
        .map_err(|e| format!("can't decode audio ({e})"))?;
    let limit = (max_seconds * f64::from(SAMPLE_RATE)) as usize * 2;
    let mut out: Vec<f32> = Vec::new();
    let mut resampler: Option<software::resampling::Context> = None;
    let mut aframe = frame::Audio::empty();
    let mut drain = |dec: &mut ff::decoder::Audio, out: &mut Vec<f32>| {
        while dec.receive_frame(&mut aframe).is_ok() {
            // Some files (mono WAVs, for one) decode with an "unspecified" channel order, which the
            // resampler sees as a different layout than the one we hand it ("Input changed") and
            // refuses every frame. Normalise the frame to the plain layout for its channel count.
            let mut layout = aframe.channel_layout();
            if layout.channels() <= 0 || layout.bits() == 0 {
                layout = ChannelLayout::default(i32::from(aframe.channels()));
                aframe.set_channel_layout(layout);
            }
            if resampler.is_none() {
                resampler = software::resampling::Context::get(
                    aframe.format(),
                    layout,
                    aframe.rate(),
                    format::Sample::F32(format::sample::Type::Packed),
                    ChannelLayout::STEREO,
                    SAMPLE_RATE,
                )
                .ok();
            }
            let Some(r) = resampler.as_mut() else { continue };
            let rate = u64::from(aframe.rate().max(1));
            let held = r.delay().map_or(0, |d| d.output.max(0) as u64);
            let capacity = (aframe.samples() as u64 * u64::from(SAMPLE_RATE)).div_ceil(rate) + held + 32;
            let mut res = frame::Audio::new(format::Sample::F32(format::sample::Type::Packed), capacity as usize, ChannelLayout::STEREO);
            if r.run(&aframe, &mut res).is_err() {
                continue;
            }
            let n = res.samples() * 2;
            out.extend(res.data(0)[..n * 4].chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])));
        }
    };
    for (s, packet) in ictx.packets() {
        if s.index() != index {
            continue;
        }
        if dec.send_packet(&packet).is_ok() {
            drain(&mut dec, &mut out);
        }
        if out.len() >= limit {
            break;
        }
    }
    let _ = dec.send_eof();
    drain(&mut dec, &mut out);
    out.truncate(limit);
    if out.is_empty() {
        return Err("the file has no sound".into());
    }
    Ok(out)
}

#[cfg(test)]
mod decode_tests {
    #[test]
    fn decodes_a_wav_file_to_48k_stereo() {
        // 1 s of a 44.1 kHz mono 660 Hz tone.
        let path = std::env::temp_dir().join("metrr_decode_test.wav");
        let rate = 44_100u32;
        let samples: Vec<i16> = (0..rate).map(|i| ((i as f32 * 660.0 * std::f32::consts::TAU / rate as f32).sin() * 12_000.0) as i16).collect();
        let mut wav = Vec::new();
        let data_len = samples.len() as u32 * 2;
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&rate.to_le_bytes());
        wav.extend_from_slice(&(rate * 2).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for s in &samples {
            wav.extend_from_slice(&s.to_le_bytes());
        }
        std::fs::write(&path, wav).unwrap();
        let out = super::decode_audio_file(path.to_str().unwrap(), 10.0).unwrap();
        let frames = out.len() / 2;
        assert!((47_000..=48_500).contains(&frames), "got {frames} frames");
        let peak = out.iter().fold(0f32, |m, s| m.max(s.abs()));
        // Mono is spread to both sides at -3 dB (0.366 × 0.707).
        assert!(peak > 0.22 && peak < 0.3, "peak {peak}");
    }
}
