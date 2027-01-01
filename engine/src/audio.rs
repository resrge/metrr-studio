//! Audio: device capture, resampling and mixing.
//!
//! Each audio source is a cpal input stream:
//!   - Input sources capture a recording device (mic, line-in, RØDECaster channels…).
//!   - Output sources capture what a playback device is playing. On Windows, cpal turns an
//!     input stream on an output device into WASAPI loopback capture.
//! Callbacks convert to 48 kHz stereo f32 and append to a per-source buffer. A mixer thread wakes
//! every 10 ms, pulls one block from each buffer, applies volume/mute, measures peaks for the
//! meters and adds the source into each of the (up to 6) tracks it's routed to. Outputs (the
//! stream, recordings) subscribe to the per-track mixes.
//!
//! cpal streams aren't `Send` on every platform, so they are created and dropped only on the
//! mixer thread.

use std::collections::{HashMap, VecDeque};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::Deserialize;

pub const SAMPLE_RATE: u32 = 48_000;
pub const CHANNELS: usize = 2;
/// 10 ms per mixer block.
pub const BLOCK_FRAMES: usize = (SAMPLE_RATE / 100) as usize;
pub(crate) const BLOCK_SAMPLES: usize = BLOCK_FRAMES * CHANNELS;
/// Number of audio tracks (mixes) sources can be routed to.
pub const TRACKS: usize = 6;

/// One 10 ms block for every track: interleaved 48 kHz stereo f32.
pub type MixBlock = [Vec<f32>; TRACKS];

/// A source starts feeding the mix once this much audio is buffered (absorbs callback jitter).
const PRIME_SAMPLES: usize = BLOCK_SAMPLES * 3; // 30 ms
/// If a source gets this far ahead (clock drift between devices), drop back to PRIME_SAMPLES.
const MAX_SAMPLES: usize = BLOCK_SAMPLES * 20; // 200 ms
/// How often to retry a device that failed or disappeared.
const RETRY_EVERY: Duration = Duration::from_secs(3);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

// ---------------------------------------------------------------------------------------------
// Descriptions from the UI
// ---------------------------------------------------------------------------------------------

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AudioKind {
    /// A recording device (microphone, line-in, mixer channel).
    Input,
    /// What a playback device is playing (desktop audio).
    Output,
    /// One app's sound (Windows process loopback); `device` is its executable name.
    App,
    /// A 440 Hz beep for 100 ms every second (for testing levels and A/V sync).
    Tone,
    /// The soundboard: every clip played with `play_sound` is mixed into this one strip.
    Soundboard,
    /// Audio pushed in by the engine (a media source), not a device.
    #[serde(skip)]
    Feed,
}

/// Where a media player puts its decoded audio (48 kHz interleaved stereo f32).
pub type FeedBuffer = Arc<Mutex<VecDeque<f32>>>;

pub fn new_feed() -> FeedBuffer {
    Arc::new(Mutex::new(VecDeque::new()))
}

/// A media source's audio as the mixer sees it.
#[derive(Clone)]
pub struct FeedDesc {
    /// Id the UI knows it by (the scene item's id).
    pub id: String,
    /// The source's key; one source shown by two items is fed once.
    pub source: String,
    pub buffer: FeedBuffer,
    pub volume: f32,
    pub muted: bool,
    pub tracks: u8,
    pub monitor: MonitorMode,
}

/// Media audio is released on its own clock, a little ahead; allow a deeper buffer than devices.
const FEED_MAX_SAMPLES: usize = BLOCK_SAMPLES * 300; // 3 s

#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioSourceDesc {
    pub id: String,
    pub kind: AudioKind,
    /// Device name from listAudioDevices(); empty means the system default.
    #[serde(default)]
    pub device: String,
    /// Linear gain (1.0 = unchanged).
    #[serde(default = "one")]
    pub volume: f32,
    #[serde(default)]
    pub muted: bool,
    /// Bit 0 = track 1 … bit 5 = track 6.
    #[serde(default = "track_one")]
    pub tracks: u8,
    /// Gain, noise suppression, gate and compressor, before the fader.
    #[serde(default)]
    pub filters: crate::filters::FiltersDesc,
    /// Play this strip on the monitoring device (to hear it in headphones / a mixer).
    #[serde(default)]
    pub monitor: MonitorMode,
    /// Turn this strip down while other strips (usually the mic) are making sound.
    #[serde(default)]
    pub duck: DuckDesc,
    /// Delay this strip's sound (ms, 0–2000) so it lines up with slower video (a camera or
    /// capture card).
    #[serde(default)]
    pub sync_offset_ms: f32,
    /// When the volume / mute changes, glide there over this long (ms). Scene audio uses it so a
    /// scene's music fades with the transition; 0 = a quick, click-free 10 ms move.
    #[serde(default)]
    pub fade_ms: f32,
}

/// The longest sync offset.
pub const MAX_SYNC_OFFSET_MS: f32 = 2000.0;
/// The most plugin latency compensated for (200 ms): beyond that a plugin is meant for mixing, not live.
pub const MAX_PLUGIN_LATENCY: usize = SAMPLE_RATE as usize / 5;

/// Plugin delay compensation: given each strip's plugin latency (frames), how long each one waits so
/// they all line up with the slowest (capped at MAX_PLUGIN_LATENCY).
fn compensation(latency: &[usize]) -> Vec<usize> {
    let most = latency.iter().map(|l| (*l).min(MAX_PLUGIN_LATENCY)).max().unwrap_or(0);
    latency.iter().map(|l| most - (*l).min(most)).collect()
}

/// A delay line for the sync offset.
#[derive(Default)]
struct Delay {
    line: VecDeque<f32>,
    len: usize,
}

impl Delay {
    fn run(&mut self, ms: f32, block: &mut [f32]) {
        let frames = (ms.clamp(0.0, MAX_SYNC_OFFSET_MS) / 1000.0 * SAMPLE_RATE as f32).round() as usize;
        self.run_frames(frames, block);
    }

    fn run_frames(&mut self, frames: usize, block: &mut [f32]) {
        let want = frames * CHANNELS;
        if want != self.len {
            // Changed: start over with silence (a jump is better than a pitch slide here).
            self.line.clear();
            self.line.resize(want, 0.0);
            self.len = want;
        }
        if want == 0 {
            return;
        }
        self.line.extend(block.iter().copied());
        for v in block.iter_mut() {
            *v = self.line.pop_front().unwrap_or(0.0);
        }
    }
}

/// Auto-ducking (a sidechain): e.g. music dips 12 dB whenever the mic is above -40 dB.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DuckDesc {
    pub enabled: bool,
    /// Strip ids that trigger it.
    pub under: Vec<String>,
    pub amount_db: f32,
    pub threshold_db: f32,
    pub attack_ms: f32,
    pub release_ms: f32,
}

impl Default for DuckDesc {
    fn default() -> Self {
        Self { enabled: false, under: Vec::new(), amount_db: 12.0, threshold_db: -40.0, attack_ms: 60.0, release_ms: 700.0 }
    }
}

// --- Soundboard --------------------------------------------------------------------------------

struct Voice {
    samples: Arc<Vec<f32>>,
    pos: usize,
    gain: f32,
}

fn voices() -> &'static Mutex<Vec<Voice>> {
    static VOICES: std::sync::OnceLock<Mutex<Vec<Voice>>> = std::sync::OnceLock::new();
    VOICES.get_or_init(|| Mutex::new(Vec::new()))
}

/// Start a clip (48 kHz interleaved stereo) on the soundboard strip. Clips overlap.
pub fn play_sound(samples: Arc<Vec<f32>>, gain: f32) {
    let mut v = lock(voices());
    // Keep it sane if someone mashes a pad.
    if v.len() >= 16 {
        v.remove(0);
    }
    v.push(Voice { samples, pos: 0, gain });
}

pub fn stop_sounds() {
    lock(voices()).clear();
}

/// How many clips are playing.
pub fn sounds_playing() -> usize {
    lock(voices()).len()
}

fn soundboard_fill(block: &mut [f32]) {
    let mut v = lock(voices());
    for voice in v.iter_mut() {
        let n = (voice.samples.len() - voice.pos).min(block.len());
        for (o, s) in block.iter_mut().zip(&voice.samples[voice.pos..voice.pos + n]) {
            *o += s * voice.gain;
        }
        voice.pos += n;
    }
    v.retain(|voice| voice.pos < voice.samples.len());
}

// --- Loudness (EBU R128 / ITU BS.1770 style) ---------------------------------------------------

/// Momentary (400 ms) and short-term (3 s) loudness of one mix, in LUFS.
struct LoudnessMeter {
    k: [crate::filters::Biquad; 2],
    blocks: VecDeque<f32>,
}

impl LoudnessMeter {
    fn new() -> Self {
        Self {
            k: [crate::filters::Biquad::high_shelf(1681.97, 4.0), crate::filters::Biquad::highpass(38.13, 0.5)],
            blocks: VecDeque::with_capacity(300),
        }
    }

    fn push(&mut self, block: &[f32]) {
        let mut sum = 0.0f64;
        for frame in block.chunks_exact(CHANNELS) {
            for (ch, v) in frame.iter().enumerate() {
                let shelved = self.k[0].run(ch, *v);
                let x = self.k[1].run(ch, shelved);
                sum += f64::from(x * x);
            }
        }
        // Mean square per channel, summed over channels (BS.1770 with equal channel weights).
        let ms = (sum / (block.len() / CHANNELS).max(1) as f64) as f32;
        if self.blocks.len() == 300 {
            self.blocks.pop_front();
        }
        self.blocks.push_back(ms);
    }

    fn lufs(&self, last: usize) -> f32 {
        let n = self.blocks.len().min(last);
        if n == 0 {
            return -70.0;
        }
        let mean: f32 = self.blocks.iter().rev().take(n).sum::<f32>() / n as f32;
        if mean <= 1e-10 {
            -70.0
        } else {
            (-0.691 + 10.0 * mean.log10()).max(-70.0)
        }
    }
}

/// Like OBS's Audio Monitoring.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MonitorMode {
    #[default]
    Off,
    /// Heard on the monitoring device and sent to the stream/recording tracks.
    Both,
    /// Heard on the monitoring device only (not streamed or recorded).
    Only,
}

fn one() -> f32 {
    1.0
}

fn track_one() -> u8 {
    1
}

#[derive(Deserialize, Debug, Clone, Default)]
pub struct AudioConfig {
    #[serde(default)]
    pub sources: Vec<AudioSourceDesc>,
    /// Playback device monitored strips are heard on ("" = Windows' default).
    #[serde(default, rename = "monitorDevice")]
    pub monitor_device: String,
}

// ---------------------------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct DeviceInfo {
    pub name: String,
    pub is_default: bool,
}

pub fn list_devices() -> (Vec<DeviceInfo>, Vec<DeviceInfo>) {
    let host = cpal::default_host();
    let default_in = host.default_input_device().map(|d| d.to_string());
    let default_out = host.default_output_device().map(|d| d.to_string());
    let collect = |devices: Option<Vec<cpal::Device>>, default: &Option<String>| {
        devices
            .unwrap_or_default()
            .into_iter()
            .map(|d| {
                let name = d.to_string();
                DeviceInfo { is_default: default.as_deref() == Some(name.as_str()), name }
            })
            .collect::<Vec<_>>()
    };
    let inputs = collect(host.input_devices().ok().map(|i| i.collect()), &default_in);
    let outputs = collect(host.output_devices().ok().map(|i| i.collect()), &default_out);
    (inputs, outputs)
}

fn find_device(kind: AudioKind, name: &str) -> Result<cpal::Device, String> {
    let host = cpal::default_host();
    let device = if name.is_empty() {
        match kind {
            AudioKind::Input => host.default_input_device(),
            AudioKind::Output => host.default_output_device(),
            AudioKind::Tone | AudioKind::Feed | AudioKind::App | AudioKind::Soundboard => None,
        }
    } else {
        let devices = match kind {
            AudioKind::Input | AudioKind::Tone | AudioKind::Feed | AudioKind::App | AudioKind::Soundboard => host.input_devices().map(|i| i.collect::<Vec<_>>()),
            AudioKind::Output => host.output_devices().map(|i| i.collect::<Vec<_>>()),
        }
        .map_err(|e| format!("Couldn't list audio devices: {e}"))?;
        devices.into_iter().find(|d| d.to_string() == name)
    };
    device.ok_or_else(|| {
        if name.is_empty() {
            "No default audio device".to_string()
        } else {
            format!("Audio device \"{name}\" isn't connected")
        }
    })
}

// ---------------------------------------------------------------------------------------------
// Resampling
// ---------------------------------------------------------------------------------------------

/// Linear-interpolating resampler from any rate to 48 kHz, stereo frames in, interleaved out.
pub struct Resampler {
    step: f64,
    t: f64,
    prev: [f32; 2],
    started: bool,
}

impl Resampler {
    pub fn new(input_rate: u32) -> Self {
        Self::between(input_rate, SAMPLE_RATE)
    }

    /// From any rate to any rate (the monitor goes from 48 kHz to the device's rate).
    pub fn between(from: u32, to: u32) -> Self {
        Self { step: f64::from(from) / f64::from(to.max(1)), t: 0.0, prev: [0.0; 2], started: false }
    }

    /// Append resampled interleaved stereo samples for `input` to `out`.
    pub fn process(&mut self, input: &[[f32; 2]], out: &mut VecDeque<f32>) {
        let n = input.len();
        if n == 0 {
            return;
        }
        if !self.started {
            self.prev = input[0];
            self.started = true;
        }
        // Index 0 is the last frame of the previous call, 1..=n are this call's frames.
        let at = |k: usize| if k == 0 { self.prev } else { input[k - 1] };
        while self.t < n as f64 {
            let i = self.t as usize;
            let f = (self.t - i as f64) as f32;
            let (a, b) = (at(i), at(i + 1));
            out.push_back(a[0] + (b[0] - a[0]) * f);
            out.push_back(a[1] + (b[1] - a[1]) * f);
            self.t += self.step;
        }
        self.t -= n as f64;
        self.prev = input[n - 1];
    }
}

// ---------------------------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------------------------

/// Samples captured by a device callback, waiting for the mixer.
type SharedBuffer = Arc<Mutex<VecDeque<f32>>>;
type SharedError = Arc<Mutex<Option<String>>>;

// --- App audio from helper processes -------------------------------------------------------------

/// Buffers of App Audio strips, by strip id, filled by the main process with what each strip's
/// helper process captured.
fn app_feeds() -> &'static Mutex<HashMap<String, (SharedBuffer, SharedError)>> {
    static FEEDS: std::sync::OnceLock<Mutex<HashMap<String, (SharedBuffer, SharedError)>>> = std::sync::OnceLock::new();
    FEEDS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Never hold more than 2 s of unread app audio (the mixer pulls every 10 ms).
const MAX_APP_BUFFERED: usize = SAMPLE_RATE as usize * CHANNELS * 2;

/// Interleaved 48 kHz stereo from a strip's helper. False if the strip isn't running.
pub fn push_app_audio(id: &str, samples: &[f32]) -> bool {
    let Some((buffer, _)) = lock(&app_feeds()).get(id).cloned() else { return false };
    let mut q = lock(&buffer);
    q.extend(samples.iter().copied());
    if q.len() > MAX_APP_BUFFERED {
        let excess = q.len() - MAX_APP_BUFFERED / 2;
        q.drain(..excess - excess % CHANNELS);
    }
    true
}

/// What a strip's helper reports (None = capturing fine).
pub fn set_app_audio_error(id: &str, error: Option<String>) {
    if let Some((_, slot)) = lock(&app_feeds()).get(id).cloned() {
        *lock(&slot) = error;
    }
}

fn build_stream(kind: AudioKind, device_name: &str, buffer: SharedBuffer, error: SharedError) -> Result<cpal::Stream, String> {
    let device = find_device(kind, device_name)?;
    let supported = match kind {
        AudioKind::Input | AudioKind::Tone | AudioKind::Feed | AudioKind::App | AudioKind::Soundboard => device.default_input_config(),
        // Loopback: capture using the playback device's own format.
        AudioKind::Output => device.default_output_config(),
    }
    .map_err(|e| format!("Couldn't read the device format: {e}"))?;

    let config: cpal::StreamConfig = supported.config();
    let channels = usize::from(config.channels).max(1);
    let rate = config.sample_rate;

    macro_rules! stream_for {
        ($t:ty) => {{
            let buffer = buffer.clone();
            let error = error.clone();
            let mut resampler = Resampler::new(rate);
            let mut frames: Vec<[f32; 2]> = Vec::new();
            device.build_input_stream::<$t, _, _>(
                config.clone(),
                move |data: &[$t], _| {
                    frames.clear();
                    for frame in data.chunks_exact(channels) {
                        let l = <f32 as cpal::FromSample<$t>>::from_sample_(frame[0]);
                        let r = if channels > 1 { <f32 as cpal::FromSample<$t>>::from_sample_(frame[1]) } else { l };
                        frames.push([l, r]);
                    }
                    let mut q = lock(&buffer);
                    resampler.process(&frames, &mut q);
                    if q.len() > MAX_SAMPLES * 2 {
                        // Mixer isn't pulling (shouldn't happen); don't grow without bound.
                        let excess = q.len() - MAX_SAMPLES;
                        q.drain(..excess - excess % CHANNELS);
                    }
                },
                move |e: cpal::Error| {
                    if is_fatal(e.kind()) {
                        *lock(&error) = Some(format!("Audio device error: {e}"));
                    }
                },
                None,
            )
        }};
    }

    let stream = match supported.sample_format() {
        cpal::SampleFormat::F32 => stream_for!(f32),
        cpal::SampleFormat::I16 => stream_for!(i16),
        cpal::SampleFormat::I32 => stream_for!(i32),
        cpal::SampleFormat::U16 => stream_for!(u16),
        cpal::SampleFormat::U8 => stream_for!(u8),
        cpal::SampleFormat::F64 => stream_for!(f64),
        other => return Err(format!("Unsupported audio sample format {other:?}")),
    }
    .map_err(|e| friendly_device_error("Couldn't open the audio device", &e.to_string(), device_name))?;

    stream.play().map_err(|e| friendly_device_error("Couldn't start the audio device", &e.to_string(), device_name))?;
    Ok(stream)
}

/// Windows audio errors in plain words (cpal passes them on as raw HRESULTs).
fn friendly_device_error(what: &str, raw: &str, device: &str) -> String {
    let name = if device.is_empty() { "the default device".to_string() } else { format!("“{device}”") };
    // AUDCLNT_E_DEVICE_IN_USE (0x8889000A)
    if raw.contains("-2004287478") || raw.to_ascii_lowercase().contains("0x8889000a") {
        return format!(
            "Another app is using {name} in exclusive mode. Close it, or in Windows Sound settings open the device's properties → Advanced and untick “Allow applications to take exclusive control”. Metrr keeps trying."
        );
    }
    // AUDCLNT_E_DEVICE_INVALIDATED (0x88890004) / unplugged
    if raw.contains("-2004287484") || raw.to_ascii_lowercase().contains("0x88890004") {
        return format!("{name} went away (unplugged or disabled). Metrr picks it up again when it's back.");
    }
    // AUDCLNT_E_UNSUPPORTED_FORMAT (0x88890008)
    if raw.contains("-2004287480") {
        return format!("{name} doesn't accept the format Windows reports for it. Try a different sample rate for it in Windows Sound settings.");
    }
    format!("{what}: {raw}")
}

/// Errors that mean the stream is dead and must be reopened. Everything else (a glitch or
/// discontinuity, the system following a new default device, no real-time priority) is
/// informational: the stream keeps running, so reopening it would only cause dropouts.
fn is_fatal(kind: cpal::ErrorKind) -> bool {
    !matches!(kind, cpal::ErrorKind::Xrun | cpal::ErrorKind::DeviceChanged | cpal::ErrorKind::RealtimeDenied)
}

struct ActiveSource {
    desc: AudioSourceDesc,
    buffer: SharedBuffer,
    error: SharedError,
    stream: Option<cpal::Stream>,
    filters: crate::filters::FilterChain,
    primed: bool,
    last_attempt: Instant,
    peak: [f32; 2],
    /// Test tone position in samples.
    phase: u64,
    /// The fader's gain right now, eased toward the target so moves never click (-1 = not set).
    cur_gain: f32,
    /// A slow glide in progress: (from gain, to gain, blocks done, blocks total).
    glide: Option<(f32, f32, u32, u32)>,
    /// Ducking: current gain, and the trigger's smoothed level.
    duck_gain: f32,
    /// This block, after filters and fader (before ducking), when there is one.
    block: Vec<f32>,
    has_block: bool,
    /// A muted strip's block as if it weren't muted (filters and volume), for separate source
    /// files: muting is about what viewers hear, and the file keeps the sound for editing.
    unmuted: Option<Vec<f32>>,
    delay: Delay,
    /// Plugin delay compensation (0.24): a strip without (or with less) VST latency waits this many
    /// frames so every strip lines up with the slowest one.
    comp: Delay,
    comp_frames: usize,
}

impl ActiveSource {
    fn new(desc: AudioSourceDesc) -> Self {
        let mut s = Self {
            phase: 0,
            filters: crate::filters::FilterChain::new(desc.filters.clone()),
            desc,
            buffer: Arc::new(Mutex::new(VecDeque::new())),
            error: Arc::new(Mutex::new(None)),
            stream: None,
            primed: false,
            last_attempt: Instant::now(),
            peak: [0.0; 2],
            cur_gain: -1.0,
            glide: None,
            duck_gain: 1.0,
            block: vec![0.0; BLOCK_SAMPLES],
            has_block: false,
            unmuted: None,
                delay: Delay::default(),
                comp: Delay::default(),
                comp_frames: 0,
        };
        s.open();
        s
    }

    fn open(&mut self) {
        self.last_attempt = Instant::now();
        if matches!(self.desc.kind, AudioKind::Tone | AudioKind::Feed | AudioKind::Soundboard) {
            return;
        }
        self.stream = None;
        lock(&self.buffer).clear();
        self.primed = false;
        if self.desc.kind == AudioKind::App {
            // App audio is captured in a helper process (app/app-audio-host.js), so a fault in
            // Windows' capture code can't take Metrr down; it arrives through `push_app_audio`.
            if lock(&self.error).is_none() {
                *lock(&self.error) = Some("Starting app audio…".into());
            }
            lock(&app_feeds()).insert(self.desc.id.clone(), (self.buffer.clone(), self.error.clone()));
            return;
        }
        match build_stream(self.desc.kind, &self.desc.device, self.buffer.clone(), self.error.clone()) {
            Ok(stream) => {
                *lock(&self.error) = None;
                self.stream = Some(stream);
            }
            Err(e) => *lock(&self.error) = Some(e),
        }
    }

    /// Pull this source's next block (scaled by its volume) into `block`. Returns false if the
    /// source contributed nothing (still buffering).
    fn next_block(&mut self, block: &mut [f32]) -> bool {
        self.peak = [0.0; 2];
        block.fill(0.0);
        if self.desc.kind == AudioKind::Tone {
            for frame in block.chunks_exact_mut(CHANNELS) {
                let t = self.phase % u64::from(SAMPLE_RATE);
                let on = t < u64::from(SAMPLE_RATE) / 10;
                let v = if on { (t as f32 * 440.0 * std::f32::consts::TAU / SAMPLE_RATE as f32).sin() * 0.5 } else { 0.0 };
                frame.fill(v);
                self.phase += 1;
            }
        } else if self.desc.kind == AudioKind::Soundboard {
            soundboard_fill(block);
        } else {
            let mut q = lock(&self.buffer);
            if !self.primed {
                // Media feeds arrive ~120 ms ahead; wait for most of that before starting.
                let prime = if self.desc.kind == AudioKind::Feed { BLOCK_SAMPLES * 10 } else { PRIME_SAMPLES };
                if q.len() < prime {
                    return false;
                }
                self.primed = true;
            }
            let max = if self.desc.kind == AudioKind::Feed { FEED_MAX_SAMPLES } else { MAX_SAMPLES };
            if q.len() > max {
                let excess = q.len() - PRIME_SAMPLES;
                q.drain(..excess - excess % CHANNELS);
            }
            let take = q.len().min(block.len());
            if take < block.len() {
                self.primed = false; // underrun: wait to re-buffer
            }
            for (i, sample) in q.drain(..take - take % CHANNELS).enumerate() {
                block[i] = sample;
            }
        }
        self.delay.run(self.desc.sync_offset_ms, block);
        // Filters run before the fader (like a channel strip on a desk), so the meter shows
        // what actually goes out.
        self.filters.process(block);
        self.comp.run_frames(self.comp_frames, block);
        self.unmuted = if self.desc.muted {
            let v = self.desc.volume.max(0.0);
            Some(block.iter().map(|x| x * v).collect())
        } else {
            None
        };
        let target = if self.desc.muted { 0.0 } else { self.desc.volume.max(0.0) };
        let (from, to) = self.next_gain(target);
        let frames = (block.len() / CHANNELS).max(1) as f32;
        for (i, v) in block.iter_mut().enumerate() {
            let t = (i / CHANNELS) as f32 / frames;
            *v *= from + (to - from) * t;
            let ch = i % CHANNELS;
            self.peak[ch] = self.peak[ch].max(v.abs());
        }
        self.cur_gain = to;
        true
    }

    /// The gain at the start and end of this block. A change normally takes one block (10 ms, no
    /// click); with `fade_ms` it glides there, even in loudness (dB), easing in and out.
    fn next_gain(&mut self, target: f32) -> (f32, f32) {
        if self.cur_gain < 0.0 {
            self.cur_gain = target;
        }
        let from = self.cur_gain;
        let blocks = (self.desc.fade_ms / 10.0).round() as u32;
        if blocks > 1 && (target - from).abs() > 1e-4 && self.glide.is_none_or(|g| (g.1 - target).abs() > 1e-6) {
            self.glide = Some((from, target, 0, blocks));
        }
        let Some((g_from, g_to, done, total)) = self.glide else { return (from, target) };
        if (g_to - target).abs() > 1e-6 {
            // A quick move (fade 0) while gliding: jump to it.
            self.glide = None;
            return (from, target);
        }
        let done = done + 1;
        let t = done as f32 / total as f32;
        let e = t * t * (3.0 - 2.0 * t);
        // In dB so it sounds even; silence counts as -60 dB, and the last step lands exactly.
        let db = |g: f32| 20.0 * g.max(0.001).log10();
        let to = if done >= total {
            self.glide = None;
            g_to
        } else {
            10f32.powf((db(g_from) + (db(g_to) - db(g_from)) * e) / 20.0)
        };
        if done < total {
            self.glide = Some((g_from, g_to, done, total));
        }
        (from, to)
    }

    /// Ease the duck gain toward where the trigger level says it should be, over this block,
    /// and apply it.
    fn apply_duck(&mut self, trigger_db: f32) {
        let d = &self.desc.duck;
        let target = if d.enabled && trigger_db > d.threshold_db { 10f32.powf(-d.amount_db.clamp(0.0, 60.0) / 20.0) } else { 1.0 };
        let ms = if target < self.duck_gain { d.attack_ms } else { d.release_ms }.max(1.0);
        let k = 1.0 - (-10.0 / ms).exp(); // per 10 ms block
        let from = self.duck_gain;
        let to = from + (target - from) * k;
        if (from - 1.0).abs() > 1e-6 || (to - 1.0).abs() > 1e-6 {
            let frames = (self.block.len() / CHANNELS).max(1) as f32;
            for (i, v) in self.block.iter_mut().enumerate() {
                let t = (i / CHANNELS) as f32 / frames;
                *v *= from + (to - from) * t;
            }
        }
        self.duck_gain = to;
    }

    /// How much ducking is turning this strip down right now (dB, 0 = not at all).
    fn duck_db(&self) -> f32 {
        -20.0 * self.duck_gain.max(1e-6).log10()
    }

    /// Add this source's next block into every track it's routed to, and into the monitor mix
    /// if it's monitored. True if it went to the monitor.
    #[cfg(test)]
    fn mix_into(&mut self, tracks: &mut MixBlock, scratch: &mut [f32], monitor: &mut [f32]) -> bool {
        if !self.next_block(scratch) {
            return false;
        }
        self.add_block(tracks, scratch, monitor)
    }

    /// Mix an already-made block (see the mixer loop) into tracks and monitor.
    fn add_block(&self, tracks: &mut MixBlock, scratch: &[f32], monitor: &mut [f32]) -> bool {
        let monitored = self.desc.monitor != MonitorMode::Off;
        if monitored {
            for (m, v) in monitor.iter_mut().zip(scratch.iter()) {
                *m += v;
            }
        }
        if self.desc.monitor == MonitorMode::Only {
            return true;
        }
        for (t, mix) in tracks.iter_mut().enumerate() {
            if self.desc.tracks & (1 << t) != 0 {
                for (m, v) in mix.iter_mut().zip(scratch.iter()) {
                    *m += v;
                }
            }
        }
        monitored
    }
}

// ---------------------------------------------------------------------------------------------
// Monitoring: monitored strips are played on a playback device
// ---------------------------------------------------------------------------------------------

/// Keep the monitor ~30 ms behind the mixer; never let it drift past 120 ms.
const MONITOR_MAX_SAMPLES: usize = BLOCK_SAMPLES * 12;
const MONITOR_KEEP_SAMPLES: usize = BLOCK_SAMPLES * 3;

struct MonitorOut {
    device: String,
    buffer: SharedBuffer,
    error: SharedError,
    _stream: cpal::Stream,
}

impl MonitorOut {
    fn open(device_name: &str) -> Result<Self, String> {
        let device = find_device(AudioKind::Output, device_name)?;
        let supported = device.default_output_config().map_err(|e| format!("Couldn't read the monitoring device's format: {e}"))?;
        let config: cpal::StreamConfig = supported.config();
        let channels = usize::from(config.channels).max(1);
        let rate = config.sample_rate;
        let buffer: SharedBuffer = Arc::new(Mutex::new(VecDeque::new()));
        let error: SharedError = Arc::new(Mutex::new(None));

        macro_rules! stream_for {
            ($t:ty) => {{
                let buffer = buffer.clone();
                let error = error.clone();
                let mut resampler = Resampler::between(SAMPLE_RATE, rate);
                let mut ready: VecDeque<f32> = VecDeque::new();
                let mut frames: Vec<[f32; 2]> = Vec::new();
                device.build_output_stream::<$t, _, _>(
                    config.clone(),
                    move |out: &mut [$t], _| {
                        let wanted = out.len() / channels * CHANNELS;
                        // Pull 48 kHz audio from the mixer and convert it to the device's rate.
                        while ready.len() < wanted {
                            let mut q = lock(&buffer);
                            if q.is_empty() {
                                break;
                            }
                            let n = q.len().min(BLOCK_SAMPLES) / CHANNELS * CHANNELS;
                            frames.clear();
                            for pair in q.drain(..n).collect::<Vec<_>>().chunks_exact(2) {
                                frames.push([pair[0], pair[1]]);
                            }
                            drop(q);
                            resampler.process(&frames, &mut ready);
                        }
                        for frame in out.chunks_mut(channels) {
                            // Silence if the mixer is behind (an underrun is a tiny gap, not a glitch loop).
                            let (l, r) = if ready.len() >= 2 { (ready.pop_front().unwrap_or(0.0), ready.pop_front().unwrap_or(0.0)) } else { (0.0, 0.0) };
                            for (c, sample) in frame.iter_mut().enumerate() {
                                let v = match c {
                                    0 => l,
                                    1 => r,
                                    _ => 0.0,
                                };
                                *sample = <$t as cpal::FromSample<f32>>::from_sample_(if channels == 1 { (l + r) * 0.5 } else { v });
                            }
                        }
                    },
                    move |e: cpal::Error| {
                        if is_fatal(e.kind()) {
                            *lock(&error) = Some(format!("Monitoring device error: {e}"));
                        }
                    },
                    None,
                )
            }};
        }
        let stream = match supported.sample_format() {
            cpal::SampleFormat::F32 => stream_for!(f32),
            cpal::SampleFormat::I16 => stream_for!(i16),
            cpal::SampleFormat::I32 => stream_for!(i32),
            cpal::SampleFormat::U16 => stream_for!(u16),
            cpal::SampleFormat::U8 => stream_for!(u8),
            cpal::SampleFormat::F64 => stream_for!(f64),
            other => return Err(format!("Unsupported monitoring sample format {other:?}")),
        }
        .map_err(|e| friendly_device_error("Couldn't open the monitoring device", &e.to_string(), device_name))?;
        stream.play().map_err(|e| friendly_device_error("Couldn't start the monitoring device", &e.to_string(), device_name))?;
        Ok(Self { device: device_name.to_string(), buffer, error, _stream: stream })
    }

    fn push(&self, block: &[f32]) {
        let mut q = lock(&self.buffer);
        q.extend(block.iter().map(|v| v.clamp(-1.0, 1.0)));
        if q.len() > MONITOR_MAX_SAMPLES {
            let excess = q.len() - MONITOR_KEEP_SAMPLES;
            q.drain(..excess - excess % CHANNELS);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Mixer thread
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct Level {
    pub id: String,
    /// Post-fader peak per channel over the last block, 0.0..=1.0+ (linear).
    pub peak: [f32; 2],
    pub error: Option<String>,
    /// How far ducking has turned this strip down (dB).
    pub duck_db: f32,
}

#[derive(Clone, Debug, Default)]
pub struct Levels {
    pub sources: Vec<Level>,
    /// Peak of each track's mix [left, right].
    pub tracks: [[f32; 2]; TRACKS],
    /// Why monitoring can't play, if it can't.
    pub monitor_error: Option<String>,
    /// Each track's loudness: [momentary 400 ms, short-term 3 s] in LUFS.
    pub loudness: [[f32; 2]; TRACKS],
}

enum Command {
    Configure(AudioConfig),
    SetFeeds(Vec<FeedDesc>),
    Shutdown,
}

/// Receives every 10 ms block of all track mixes.
pub type BlockSink = Sender<Arc<MixBlock>>;
type Sinks = Arc<Mutex<HashMap<String, BlockSink>>>;

/// Editable recording: every strip's own 10 ms block (after its filters, fader and ducking:
/// what went into the mix), by strip id. Sent just before the matching `MixBlock`.
pub type StemBlock = Vec<(String, Vec<f32>)>;

/// A stem id ending in this takes the strip's sound even while it's muted.
pub const UNMUTED: &str = "#unmuted";

/// The samples for one stem id: "<strip>" as heard (muted = silent), "<strip>#unmuted" with the
/// sound kept while muted (its own entry when muted, else the same as heard). None = no sound
/// from that strip this block.
pub fn stem_samples<'a>(stems: &'a StemBlock, id: &str) -> Option<&'a [f32]> {
    let find = |k: &str| stems.iter().find(|(sid, _)| sid == k).map(|(_, b)| &b[..]);
    find(id).or_else(|| id.strip_suffix(UNMUTED).and_then(find))
}
pub type StemSink = Sender<Arc<StemBlock>>;
type StemSinks = Arc<Mutex<HashMap<String, StemSink>>>;

pub struct Mixer {
    tx: Sender<Command>,
    levels: Arc<Mutex<Levels>>,
    sinks: Sinks,
    stem_sinks: StemSinks,
    thread: Option<JoinHandle<()>>,
}

impl Mixer {
    pub fn start() -> Self {
        let (tx, rx) = mpsc::channel();
        let levels = Arc::new(Mutex::new(Levels::default()));
        let sinks: Sinks = Arc::new(Mutex::new(HashMap::new()));
        let stem_sinks: StemSinks = Arc::new(Mutex::new(HashMap::new()));
        let (l, s, st) = (levels.clone(), sinks.clone(), stem_sinks.clone());
        let thread = std::thread::Builder::new()
            .name("audio-mixer".into())
            .spawn(move || mixer_thread(rx, l, s, st))
            .ok();
        Self { tx, levels, sinks, stem_sinks, thread }
    }

    pub fn configure(&self, config: AudioConfig) {
        let _ = self.tx.send(Command::Configure(config));
    }

    /// Replace the set of media feeds (keeps buffers of feeds that are still there).
    pub fn set_feeds(&self, feeds: Vec<FeedDesc>) {
        let _ = self.tx.send(Command::SetFeeds(feeds));
    }

    pub fn levels(&self) -> Levels {
        lock(&self.levels).clone()
    }

    /// Start sending mixed blocks to an output (replaces any sink with the same id).
    pub fn add_sink(&self, id: &str, sink: BlockSink) {
        lock(&self.sinks).insert(id.to_string(), sink);
    }

    pub fn remove_sink(&self, id: &str) {
        lock(&self.sinks).remove(id);
        lock(&self.stem_sinks).remove(id);
    }

    /// A sink that also gets every strip's stem. Both are added under the mixer's send locks, so
    /// each stem block is always followed by its own mix block.
    pub fn add_sink_with_stems(&self, id: &str, sink: BlockSink, stems: StemSink) {
        let mut st = lock(&self.stem_sinks);
        let mut mix = lock(&self.sinks);
        st.insert(id.to_string(), stems);
        mix.insert(id.to_string(), sink);
    }
}

impl Drop for Mixer {
    fn drop(&mut self) {
        let _ = self.tx.send(Command::Shutdown);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn mixer_thread(rx: Receiver<Command>, levels: Arc<Mutex<Levels>>, sinks: Sinks, stem_sinks: StemSinks) {
    crate::platform::init_thread();
    let interval = Duration::from_millis(10);
    let mut sources: Vec<ActiveSource> = Vec::new();
    let mut feeds: Vec<ActiveSource> = Vec::new();
    let mut next = Instant::now();
    let mut monitor_device = String::new();
    let mut monitor: Option<MonitorOut> = None;
    let mut monitor_error: Option<String> = None;
    let mut monitor_tried: Option<Instant> = None;
    let mut loudness: Vec<LoudnessMeter> = (0..TRACKS).map(|_| LoudnessMeter::new()).collect();

    loop {
        while let Ok(cmd) = rx.try_recv() {
            match cmd {
                Command::Shutdown => return,
                Command::SetFeeds(list) => {
                    feeds = list
                        .into_iter()
                        .map(|f| {
                            let primed = feeds.iter().find(|o| o.desc.id == f.id).is_some_and(|o| o.primed);
                            ActiveSource {
                                desc: AudioSourceDesc {
                                    id: f.id,
                                    kind: AudioKind::Feed,
                                    device: String::new(),
                                    volume: f.volume,
                                    muted: f.muted,
                                    tracks: f.tracks,
                                    filters: Default::default(),
                                    monitor: f.monitor,
                                    duck: DuckDesc::default(),
                                    sync_offset_ms: 0.0,
                                    fade_ms: 0.0,
                                },
                                buffer: f.buffer,
                                error: Arc::new(Mutex::new(None)),
                                stream: None,
                                                    filters: crate::filters::FilterChain::new(Default::default()),
                                primed,
                                last_attempt: Instant::now(),
                                peak: [0.0; 2],
                                phase: 0,
                                cur_gain: -1.0,
                                glide: None,
                                duck_gain: 1.0,
                                block: vec![0.0; BLOCK_SAMPLES],
                                has_block: false,
                                unmuted: None,
                delay: Delay::default(),
                comp: Delay::default(),
                comp_frames: 0,
                            }
                        })
                        .collect();
                }
                Command::Configure(config) => {
                    if config.monitor_device != monitor_device {
                        monitor_device = config.monitor_device.clone();
                        monitor = None;
                        monitor_tried = None;
                    }
                    // Keep running streams whose device didn't change; just update gain/mute.
                    let mut old: HashMap<String, ActiveSource> =
                        sources.drain(..).map(|s| (s.desc.id.clone(), s)).collect();
                    // Close what's going away (or changing device) first, so a new stream never
                    // opens a device while the old one still has it.
                    let keep: std::collections::HashSet<String> = config
                        .sources
                        .iter()
                        .filter(|d| old.get(&d.id).is_some_and(|s| s.desc.kind == d.kind && s.desc.device == d.device))
                        .map(|d| d.id.clone())
                        .collect();
                    old.retain(|id, _| keep.contains(id));
                    // App feeds of strips that are gone stop receiving.
                    let ids: std::collections::HashSet<&str> = config.sources.iter().map(|d| d.id.as_str()).collect();
                    lock(&app_feeds()).retain(|id, _| ids.contains(id.as_str()));
                    for desc in config.sources {
                        match old.remove(&desc.id) {
                            Some(mut s) if s.desc.kind == desc.kind && s.desc.device == desc.device => {
                                s.filters.configure(desc.filters.clone());
                                s.desc = desc;
                                sources.push(s);
                            }
                            _ => sources.push(ActiveSource::new(desc)),
                        }
                    }
                }
            }
        }

        // Retry devices that failed or went away (e.g. a USB mixer that was unplugged).
        for s in sources.iter_mut() {
            // (An app capture's thread handles its own retries; only restart it if it never started.)
            let failed = match s.desc.kind {
                AudioKind::Tone | AudioKind::Feed | AudioKind::Soundboard => false,
                // Fed by its helper process, which handles retries itself.
                AudioKind::App => false,
                _ => s.stream.is_none() || lock(&s.error).is_some(),
            };
            if failed && s.last_attempt.elapsed() >= RETRY_EVERY {
                s.open();
            }
        }

        // The monitoring device is open only while something is monitored.
        let want_monitor = sources.iter().chain(feeds.iter()).any(|s| s.desc.monitor != MonitorMode::Off);
        if !want_monitor {
            monitor = None;
            monitor_error = None;
        } else {
            if monitor.as_ref().is_some_and(|m| lock(&m.error).is_some() || m.device != monitor_device) {
                monitor_error = monitor.as_ref().and_then(|m| lock(&m.error).clone());
                monitor = None;
            }
            if monitor.is_none() && monitor_tried.is_none_or(|t| t.elapsed() >= RETRY_EVERY) {
                monitor_tried = Some(Instant::now());
                match MonitorOut::open(&monitor_device) {
                    Ok(m) => {
                        monitor = Some(m);
                        monitor_error = None;
                    }
                    Err(e) => monitor_error = Some(e),
                }
            }
        }

        let mut tracks: MixBlock = std::array::from_fn(|_| vec![0.0f32; BLOCK_SAMPLES]);
        let mut monitor_mix = vec![0.0f32; BLOCK_SAMPLES];
        // 0) Plugin delay compensation: VST plugins that look ahead report a latency; every other
        //    strip waits the difference so voices and game audio stay together (capped).
        let lat: Vec<usize> = sources.iter().chain(feeds.iter()).map(|s| s.filters.latency_frames()).collect();
        for (s, c) in sources.iter_mut().chain(feeds.iter_mut()).zip(compensation(&lat)) {
            s.comp_frames = c;
        }
        // 1) Every strip makes its block (filters and fader applied).
        for s in sources.iter_mut().chain(feeds.iter_mut()) {
            let mut block = std::mem::take(&mut s.block);
            block.resize(BLOCK_SAMPLES, 0.0);
            s.has_block = s.next_block(&mut block);
            s.block = block;
        }
        // 2) Ducking: each ducked strip follows the loudest of its triggers.
        let level_db: HashMap<&str, f32> = sources
            .iter()
            .chain(feeds.iter())
            .map(|s| {
                let p = if s.has_block { s.peak[0].max(s.peak[1]) } else { 0.0 };
                (s.desc.id.as_str(), 20.0 * p.max(1e-6).log10())
            })
            .collect();
        let triggers: Vec<f32> = sources
            .iter()
            .chain(feeds.iter())
            .map(|s| s.desc.duck.under.iter().filter_map(|id| level_db.get(id.as_str())).fold(-120.0f32, |m, v| m.max(*v)))
            .collect();
        for (s, trig) in sources.iter_mut().chain(feeds.iter_mut()).zip(triggers) {
            if s.has_block {
                s.apply_duck(trig);
            }
        }
        // 3) Mix.
        for s in sources.iter().chain(feeds.iter()) {
            if s.has_block {
                s.add_block(&mut tracks, &s.block, &mut monitor_mix);
            }
        }
        for (meter, mix) in loudness.iter_mut().zip(tracks.iter()) {
            meter.push(mix);
        }
        if let Some(m) = &monitor {
            m.push(&monitor_mix);
        }
        let mut track_peaks = [[0.0f32; 2]; TRACKS];
        for (t, mix) in tracks.iter_mut().enumerate() {
            for (i, v) in mix.iter_mut().enumerate() {
                *v = v.clamp(-1.0, 1.0);
                track_peaks[t][i % CHANNELS] = track_peaks[t][i % CHANNELS].max(v.abs());
            }
        }

        {
            let mut l = lock(&levels);
            l.tracks = track_peaks;
            l.monitor_error = monitor_error.clone();
            for (t, m) in loudness.iter().enumerate() {
                l.loudness[t] = [m.lufs(40), m.lufs(300)];
            }
            l.sources = sources
                .iter()
                .chain(feeds.iter())
                .map(|s| Level { id: s.desc.id.clone(), peak: s.peak, error: lock(&s.error).clone(), duck_db: s.duck_db() })
                .collect();
        }

        {
            // Stems first, so an output that takes both finds the stems already waiting. Both
            // locks are held together so a sink added meanwhile gets matching pairs.
            let stem_sinks = lock(&stem_sinks);
            if !stem_sinks.is_empty() {
                let mut stems: StemBlock = Vec::new();
                for s in sources.iter().chain(feeds.iter()).filter(|s| s.has_block && s.desc.monitor != MonitorMode::Only) {
                    stems.push((s.desc.id.clone(), s.block.clone()));
                    // Muted: also the sound it would have, under "<id>#unmuted" (see stem_samples).
                    if let Some(u) = &s.unmuted {
                        stems.push((format!("{}{UNMUTED}", s.desc.id), u.clone()));
                    }
                }
                let stems = Arc::new(stems);
                for tx in stem_sinks.values() {
                    let _ = tx.send(stems.clone());
                }
            }
            let sinks = lock(&sinks);
            if !sinks.is_empty() {
                let block = Arc::new(tracks);
                for tx in sinks.values() {
                    let _ = tx.send(block.clone());
                }
            }
        }

        next += interval;
        let now = Instant::now();
        if next > now {
            std::thread::sleep(next - now);
        } else if now - next > interval * 5 {
            next = now; // we were stalled; don't try to catch up in a burst
        }
    }
}


#[cfg(test)]
mod tests {

    #[test]
    fn device_in_use_reads_as_words() {
        let raw = "Failed to initialize audio client: OS Error -2004287478 (FormatMessageW() returned error 317)";
        let msg = super::friendly_device_error("Couldn't open the audio device", raw, "Game (RØDECaster)");
        assert!(msg.starts_with("Another app is using “Game (RØDECaster)” in exclusive mode"), "{msg}");
        assert!(super::friendly_device_error("x", "other", "").ends_with(": other"));
    }

    use super::*;

    #[test]
    fn resampler_keeps_rate_and_continuity() {
        // 1 second of 44.1 kHz in uneven chunks -> ~48000 frames out.
        let mut r = Resampler::new(44_100);
        let mut out = VecDeque::new();
        let mut produced_in = 0;
        for chunk in [441usize, 1000, 37, 2000, 40622] {
            let input: Vec<[f32; 2]> =
                (produced_in..produced_in + chunk).map(|i| [(i as f32 * 0.001).sin(), -1.0]).collect();
            produced_in += chunk;
            r.process(&input, &mut out);
        }
        assert_eq!(produced_in, 44_100);
        let frames = out.len() / 2;
        assert!((47_990..=48_010).contains(&frames), "got {frames} frames");
        assert!(out.iter().skip(1).step_by(2).all(|&v| (v + 1.0).abs() < 1e-6), "right channel stays -1");
        // Smooth: no jumps bigger than the sine can make between neighbouring samples.
        let left: Vec<f32> = out.iter().step_by(2).copied().collect();
        assert!(left.windows(2).all(|w| (w[1] - w[0]).abs() < 0.002));
    }

    #[test]
    fn passthrough_at_48k() {
        let mut r = Resampler::new(48_000);
        let mut out = VecDeque::new();
        let input: Vec<[f32; 2]> = (0..480).map(|i| [i as f32, 0.0]).collect();
        r.process(&input, &mut out);
        r.process(&input, &mut out);
        assert_eq!(out.len() / 2, 960);
    }

    #[test]
    fn ducking_dips_by_the_amount_and_recovers() {
        let desc = AudioSourceDesc {
            id: "music".into(),
            kind: AudioKind::Input,
            device: "x".into(),
            volume: 1.0,
            muted: false,
            tracks: 1,
            filters: Default::default(),
            monitor: MonitorMode::Off,
            duck: DuckDesc { enabled: true, under: vec!["mic".into()], amount_db: 12.0, threshold_db: -40.0, attack_ms: 50.0, release_ms: 300.0 },
            sync_offset_ms: 0.0,
            fade_ms: 0.0,
        };
        let mut s = ActiveSource::new(desc);
        let run = |s: &mut ActiveSource, trig: f32, blocks: usize| {
            for _ in 0..blocks {
                s.block = vec![0.5; BLOCK_SAMPLES];
                s.apply_duck(trig);
            }
            s.block.iter().fold(0.0f32, |m, v| m.max(v.abs()))
        };
        let ducked = run(&mut s, -10.0, 60);
        assert!((ducked - 0.5 * 10f32.powf(-12.0 / 20.0)).abs() < 0.01, "ducked to {ducked}");
        assert!((s.duck_db() - 12.0).abs() < 0.2);
        let back = run(&mut s, -120.0, 400);
        assert!(back > 0.49, "recovered to {back}");
    }

    #[test]
    fn loudness_reads_a_minus_20_tone_as_about_minus_20_lufs() {
        let mut m = LoudnessMeter::new();
        let mut t = 0usize;
        for _ in 0..300 {
            let mut b = vec![0.0; BLOCK_SAMPLES];
            for f in b.chunks_exact_mut(CHANNELS) {
                f.fill((t as f32 * 997.0 * std::f32::consts::TAU / SAMPLE_RATE as f32).sin() * 0.1);
                t += 1;
            }
            m.push(&b);
        }
        let short = m.lufs(300);
        assert!((short + 20.0).abs() < 0.7, "{short} LUFS");
        assert!(LoudnessMeter::new().lufs(40) <= -69.0);
    }

    #[test]
    fn soundboard_clips_mix_and_finish() {
        stop_sounds();
        play_sound(Arc::new(vec![0.25; BLOCK_SAMPLES + 100]), 1.0);
        play_sound(Arc::new(vec![0.25; 50]), 2.0);
        let mut b = vec![0.0; BLOCK_SAMPLES];
        soundboard_fill(&mut b);
        assert!((b[0] - 0.75).abs() < 1e-6 && (b[100] - 0.25).abs() < 1e-6);
        assert_eq!(sounds_playing(), 1);
        let mut b = vec![0.0; BLOCK_SAMPLES];
        soundboard_fill(&mut b);
        assert_eq!(sounds_playing(), 0);
    }

    #[test]
    fn monitor_only_skips_the_tracks_and_both_goes_everywhere() {
        let make = |monitor| {
            let desc = AudioSourceDesc { id: "m".into(), kind: AudioKind::Input, device: "x".into(), volume: 1.0, muted: false, tracks: 0b1, filters: Default::default(), monitor, duck: DuckDesc::default(), sync_offset_ms: 0.0, fade_ms: 0.0 };
            let s = ActiveSource {
                desc,
                filters: crate::filters::FilterChain::new(Default::default()),
                buffer: Arc::new(Mutex::new(VecDeque::new())),
                error: Arc::new(Mutex::new(None)),
                stream: None,
                primed: false,
                last_attempt: Instant::now(),
                peak: [0.0; 2],
                phase: 0,
                cur_gain: -1.0,
                glide: None,
                duck_gain: 1.0,
                block: vec![0.0; BLOCK_SAMPLES],
                has_block: false,
                unmuted: None,
                delay: Delay::default(),
                comp: Delay::default(),
                comp_frames: 0,
            };
            lock(&s.buffer).extend(std::iter::repeat(0.5f32).take(BLOCK_SAMPLES * 8));
            s
        };
        for (mode, in_tracks, in_monitor) in [(MonitorMode::Off, true, false), (MonitorMode::Both, true, true), (MonitorMode::Only, false, true)] {
            let mut s = make(mode);
            let mut scratch = vec![0.0; BLOCK_SAMPLES];
            let (mut heard_track, mut heard_monitor) = (false, false);
            for _ in 0..6 {
                let mut tracks: MixBlock = std::array::from_fn(|_| vec![0.0f32; BLOCK_SAMPLES]);
                let mut mon = vec![0.0f32; BLOCK_SAMPLES];
                s.mix_into(&mut tracks, &mut scratch, &mut mon);
                heard_track |= tracks[0].iter().any(|v| *v > 0.0);
                heard_monitor |= mon.iter().any(|v| *v > 0.0);
            }
            assert_eq!((heard_track, heard_monitor), (in_tracks, in_monitor), "{mode:?}");
        }
    }

    #[test]
    fn resampler_goes_down_to_a_device_rate() {
        let mut r = Resampler::between(48_000, 44_100);
        let mut out = VecDeque::new();
        r.process(&vec![[0.25, -0.25]; 4800], &mut out);
        let frames = out.len() / 2;
        assert!((4405..=4415).contains(&frames), "{frames}");
    }

    #[test]
    fn plugin_latency_lines_strips_up() {
        assert_eq!(compensation(&[0, 0]), vec![0, 0]);
        // A mic with a 5 ms look-ahead limiter (240 frames): game audio waits 240 frames, the mic none.
        assert_eq!(compensation(&[240, 0, 0]), vec![0, 240, 240]);
        assert_eq!(compensation(&[240, 96]), vec![0, 144]);
        // A plugin reporting seconds of latency is capped.
        assert_eq!(compensation(&[480_000, 0]), vec![0, MAX_PLUGIN_LATENCY]);
        // The delay line itself, in frames.
        let mut d = Delay::default();
        let mut out = Vec::new();
        for i in 0..3 {
            let mut block = vec![0.0f32; BLOCK_SAMPLES];
            if i == 0 {
                block[0] = 1.0;
            }
            d.run_frames(240, &mut block);
            out.extend(block);
        }
        assert_eq!(out.iter().position(|&v| v > 0.5), Some(240 * CHANNELS));
    }

    #[test]
        fn sync_offset_delays_by_the_set_time() {
        let mut d = Delay::default();
        // 100 ms = 4800 frames = 9600 samples; feed a click in the first block.
        let mut out = Vec::new();
        for i in 0..20 {
            let mut block = vec![0.0f32; BLOCK_SAMPLES];
            if i == 0 {
                block[0] = 1.0;
                block[1] = 1.0;
            }
            d.run(100.0, &mut block);
            out.extend(block);
        }
        let at = out.iter().position(|&v| v > 0.5).unwrap();
        assert_eq!(at, 4800 * CHANNELS);
        // Off: untouched.
        let mut off = Delay::default();
        let mut block = vec![0.25f32; BLOCK_SAMPLES];
        off.run(0.0, &mut block);
        assert!(block.iter().all(|&v| v == 0.25));
    }

    #[test]
    fn scene_fades_glide_over_their_time() {
        let desc = AudioSourceDesc { id: "m".into(), kind: AudioKind::Input, device: "x".into(), volume: 1.0, muted: false, tracks: 1, filters: Default::default(), monitor: MonitorMode::Off, duck: DuckDesc::default(), sync_offset_ms: 0.0, fade_ms: 0.0 };
        let mut s = ActiveSource {
            desc,
            filters: crate::filters::FilterChain::new(Default::default()),
            buffer: Arc::new(Mutex::new(VecDeque::new())),
            error: Arc::new(Mutex::new(None)),
            stream: None,
            primed: false,
            last_attempt: Instant::now(),
            peak: [0.0; 2],
            phase: 0,
            cur_gain: -1.0,
            glide: None,
            duck_gain: 1.0,
            block: vec![0.0; BLOCK_SAMPLES],
            has_block: false,
            unmuted: None,
            delay: Delay::default(),
            comp: Delay::default(),
            comp_frames: 0,
        };
        assert_eq!(s.next_gain(1.0), (1.0, 1.0));
        // Music down to -20 dB over 1 s: 100 blocks, halfway it's about -10 dB.
        s.desc.fade_ms = 1000.0;
        let target = 0.1;
        let mut gains = Vec::new();
        for _ in 0..100 {
            let (_, to) = s.next_gain(target);
            s.cur_gain = to;
            gains.push(to);
        }
        assert!(gains.windows(2).all(|w| w[1] <= w[0] + 1e-6), "only goes down");
        let mid = 20.0 * gains[49].log10();
        assert!((-12.0..-8.0).contains(&mid), "halfway in loudness: {mid} dB");
        assert!((gains[99] - target).abs() < 1e-6, "lands exactly");
        // Fading to silence ends at true silence; a quick move (fade 0) interrupts a glide.
        for _ in 0..50 {
            let (_, to) = s.next_gain(0.0);
            s.cur_gain = to;
        }
        assert!(s.cur_gain > 0.0, "still fading");
        s.desc.fade_ms = 0.0;
        assert_eq!(s.next_gain(0.5).1, 0.5);
    }

    #[test]
    fn mixing_applies_gain_mute_and_priming() {
        let desc = AudioSourceDesc { id: "a".into(), kind: AudioKind::Input, device: "x".into(), volume: 0.5, muted: false, tracks: 0b101, filters: Default::default(), monitor: MonitorMode::Off, duck: DuckDesc::default(), sync_offset_ms: 0.0, fade_ms: 0.0 };
        let mut s = ActiveSource {
            desc,
            filters: crate::filters::FilterChain::new(Default::default()),
            buffer: Arc::new(Mutex::new(VecDeque::new())),
            error: Arc::new(Mutex::new(None)),
            stream: None,
            primed: false,
            last_attempt: Instant::now(),
            peak: [0.0; 2],
            phase: 0,
            cur_gain: -1.0,
            glide: None,
            duck_gain: 1.0,
            block: vec![0.0; BLOCK_SAMPLES],
            has_block: false,
            unmuted: None,
                delay: Delay::default(),
                comp: Delay::default(),
                comp_frames: 0,
        };
        let mut scratch = vec![0.0; BLOCK_SAMPLES];
        let fresh = || -> MixBlock { std::array::from_fn(|_| vec![0.0f32; BLOCK_SAMPLES]) };
        let mut mix = fresh();
        lock(&s.buffer).extend(std::iter::repeat(0.8).take(BLOCK_SAMPLES));
        s.mix_into(&mut mix, &mut scratch, &mut vec![0.0; BLOCK_SAMPLES]);
        assert!(mix.iter().flatten().all(|&v| v == 0.0), "not primed yet: silence");

        lock(&s.buffer).extend(std::iter::repeat(0.8).take(PRIME_SAMPLES));
        s.mix_into(&mut mix, &mut scratch, &mut vec![0.0; BLOCK_SAMPLES]);
        // Routed to tracks 1 and 3 only.
        assert!(mix[0].iter().all(|&v| (v - 0.4).abs() < 1e-6), "0.8 * 0.5 gain on track 1");
        assert!(mix[2].iter().all(|&v| (v - 0.4).abs() < 1e-6), "and on track 3");
        assert!(mix[1].iter().chain(&mix[3]).chain(&mix[4]).chain(&mix[5]).all(|&v| v == 0.0), "nothing elsewhere");
        assert!((s.peak[0] - 0.4).abs() < 1e-6);

        // Muting fades out over one block (no click), then it's silent.
        s.desc.muted = true;
        lock(&s.buffer).extend(std::iter::repeat(0.8).take(BLOCK_SAMPLES * 2));
        let mut mix = fresh();
        s.mix_into(&mut mix, &mut scratch, &mut vec![0.0; BLOCK_SAMPLES]);
        assert!((mix[0][0] - 0.4).abs() < 1e-3 && mix[0][BLOCK_SAMPLES - 1].abs() < 0.01, "fades out");
        let mut mix = fresh();
        s.mix_into(&mut mix, &mut scratch, &mut vec![0.0; BLOCK_SAMPLES]);
        assert!(mix.iter().flatten().all(|&v| v == 0.0), "muted");
        // ...but a separate source file keeps the sound (filters and volume, not the mute).
        let kept = s.unmuted.as_ref().expect("muted strips keep their sound for source files");
        assert!(kept.iter().all(|&v| (v - 0.4).abs() < 1e-6), "0.8 * 0.5 volume, unmuted");
        s.desc.muted = false;
        lock(&s.buffer).extend(std::iter::repeat(0.8).take(BLOCK_SAMPLES));
        s.mix_into(&mut mix, &mut scratch, &mut vec![0.0; BLOCK_SAMPLES]);
        assert!(s.unmuted.is_none(), "unmuted: the normal block is used");
    }

    #[test]
    fn stem_samples_keep_sound_while_muted() {
        let heard = vec![0.0f32; 4];
        let kept = vec![0.5f32; 4];
        let other = vec![0.2f32; 4];
        // Muted mic: silent as heard, its own "#unmuted" entry with the sound.
        let muted: StemBlock = vec![("mic".into(), heard.clone()), (format!("mic{UNMUTED}"), kept.clone()), ("game".into(), other.clone())];
        assert_eq!(stem_samples(&muted, "mic"), Some(&heard[..]));
        assert_eq!(stem_samples(&muted, &format!("mic{UNMUTED}")), Some(&kept[..]));
        // Not muted: "#unmuted" is the same as heard.
        assert_eq!(stem_samples(&muted, &format!("game{UNMUTED}")), Some(&other[..]));
        // No sound from that strip this block.
        assert_eq!(stem_samples(&muted, &format!("cam{UNMUTED}")), None);
    }

    #[test]
    fn glitches_are_not_fatal() {
        assert!(!is_fatal(cpal::ErrorKind::Xrun));
        assert!(!is_fatal(cpal::ErrorKind::DeviceChanged));
        assert!(is_fatal(cpal::ErrorKind::DeviceNotAvailable));
        assert!(is_fatal(cpal::ErrorKind::StreamInvalidated));
    }
}
