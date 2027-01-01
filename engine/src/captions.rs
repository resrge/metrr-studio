//! Live captions (0.23): speech from one mixer strip becomes text, worked out on this PC.
//!
//! - Speech recognition: a streaming Zipformer transducer from sherpa-onnx (k2-fsa, Apache-2.0),
//!   run by ONNX Runtime (the same one background removal uses). It's made for live audio: words
//!   come out about a third of a second after they're said, and revise as more audio arrives.
//! - Features: 80-bin log-mel filterbanks computed like Kaldi's (25 ms frames every 10 ms).
//! - Output: the newest lines for the Captions source, finished lines with times (for .srt
//!   files), and CEA-608 roll-up captions that stream outputs put inside the video (Twitch and
//!   YouTube show them behind the CC button).
//!
//! The model folder holds encoder / decoder / joiner `.onnx` files and `tokens.txt` (Metrr
//! downloads it the first time captions are turned on).

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::audio::{MixBlock, StemBlock};

// --- Features -----------------------------------------------------------------------------------

const RATE: usize = 16_000;
const FRAME_LEN: usize = 400; // 25 ms
const FRAME_SHIFT: usize = 160; // 10 ms
const FFT: usize = 512;
const BINS: usize = 80;

/// Kaldi-style log-mel filterbank, fed 16 kHz samples in [-1, 1] as they arrive (no dither,
/// frames centred like `snip_edges = false`, Povey window, pre-emphasis 0.97, 20 Hz to 7.6 kHz).
pub struct Fbank {
    samples: Vec<f32>,
    /// Sample index of `samples[0]`.
    offset: usize,
    next_frame: usize,
    window: Vec<f32>,
    mel: Vec<(usize, Vec<f32>)>,
}

impl Default for Fbank {
    fn default() -> Self {
        Self::new()
    }
}

impl Fbank {
    pub fn new() -> Self {
        let window = (0..FRAME_LEN).map(|i| (0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (FRAME_LEN - 1) as f32).cos()).powf(0.85)).collect();
        // Mel triangles over the 256 FFT bins (Kaldi's MelBanks).
        let mel_of = |f: f32| 1127.0 * (1.0 + f / 700.0).ln();
        let (lo, hi) = (mel_of(20.0), mel_of(RATE as f32 / 2.0 - 400.0));
        let delta = (hi - lo) / (BINS + 1) as f32;
        let bin_hz = RATE as f32 / FFT as f32;
        let mel = (0..BINS)
            .map(|b| {
                let (left, centre, right) = (lo + b as f32 * delta, lo + (b + 1) as f32 * delta, lo + (b + 2) as f32 * delta);
                let mut first = usize::MAX;
                let mut w = Vec::new();
                for i in 0..FFT / 2 {
                    let m = mel_of(bin_hz * i as f32);
                    if m > left && m < right {
                        if first == usize::MAX {
                            first = i;
                        }
                        w.push(if m <= centre { (m - left) / (centre - left) } else { (right - m) / (right - centre) });
                    } else if first != usize::MAX {
                        break;
                    }
                }
                (first.min(FFT / 2), w)
            })
            .collect();
        Self { samples: Vec::new(), offset: 0, next_frame: 0, window, mel }
    }

    /// Add samples; returns every frame now complete.
    pub fn push(&mut self, samples: &[f32]) -> Vec<[f32; BINS]> {
        self.samples.extend_from_slice(samples);
        let total = self.offset + self.samples.len();
        let mut out = Vec::new();
        loop {
            // Frame i is centred on i·shift + shift/2 (snip_edges = false).
            let start = (self.next_frame * FRAME_SHIFT + FRAME_SHIFT / 2) as isize - (FRAME_LEN / 2) as isize;
            let end = start + FRAME_LEN as isize;
            if end as usize > total {
                break;
            }
            out.push(self.frame(start));
            self.next_frame += 1;
        }
        // Keep what the next frame still needs (and a frame's worth for reflection at the start).
        let keep_from = ((self.next_frame * FRAME_SHIFT + FRAME_SHIFT / 2) as isize - (FRAME_LEN / 2) as isize).max(0) as usize;
        if keep_from > self.offset + FRAME_LEN {
            let drop = keep_from - self.offset - FRAME_LEN;
            self.samples.drain(..drop.min(self.samples.len()));
            self.offset += drop;
        }
        out
    }

    fn frame(&self, start: isize) -> [f32; BINS] {
        let mut x = [0.0f32; FFT];
        for (i, v) in x.iter_mut().take(FRAME_LEN).enumerate() {
            // Before the first sample: reflected (Kaldi does this at the edges).
            let mut s = start + i as isize;
            if s < 0 {
                s = -s - 1;
            }
            *v = self.samples.get(s as usize - self.offset.min(s as usize)).copied().unwrap_or(0.0);
        }
        let mean = x[..FRAME_LEN].iter().sum::<f32>() / FRAME_LEN as f32;
        for v in &mut x[..FRAME_LEN] {
            *v -= mean;
        }
        for i in (1..FRAME_LEN).rev() {
            x[i] -= 0.97 * x[i - 1];
        }
        x[0] -= 0.97 * x[0];
        for (v, w) in x.iter_mut().zip(&self.window) {
            *v *= w;
        }
        let power = power_spectrum(&x);
        let mut out = [0.0f32; BINS];
        for (b, (first, w)) in self.mel.iter().enumerate() {
            let e: f32 = w.iter().enumerate().map(|(k, wt)| wt * power[first + k]).sum();
            out[b] = e.max(f32::EPSILON).ln();
        }
        out
    }
}

/// |FFT|² of 512 real samples, bins 0..=256 (radix-2, in place).
fn power_spectrum(x: &[f32; FFT]) -> Vec<f32> {
    let n = FFT;
    let mut re: Vec<f32> = x.to_vec();
    let mut im = vec![0.0f32; n];
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * std::f64::consts::PI / len as f64;
        for i in (0..n).step_by(len) {
            for k in 0..len / 2 {
                let (s, c) = (ang * k as f64).sin_cos();
                let (wr, wi) = (c as f32, s as f32);
                let (a, b) = (i + k, i + k + len / 2);
                let (tr, ti) = (re[b] * wr - im[b] * wi, re[b] * wi + im[b] * wr);
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
            }
        }
        len <<= 1;
    }
    (0..=n / 2).map(|k| re[k] * re[k] + im[k] * im[k]).collect()
}

// --- Recognizer ---------------------------------------------------------------------------------

/// A streaming transducer: encoder (with its caches), decoder and joiner, greedy search.
pub struct Recognizer {
    encoder: ort::session::Session,
    decoder: ort::session::Session,
    joiner: ort::session::Session,
    tokens: Vec<String>,
    /// Encoder cache inputs, in input order after `x`: (name, shape, is int64, values).
    states: Vec<(String, Vec<usize>, bool, Vec<f32>, Vec<i64>)>,
    chunk: usize,
    shift: usize,
    context: Vec<i64>,
    decoder_out: Vec<f32>,
    frames: Vec<[f32; BINS]>,
    fbank: Fbank,
    /// Tokens of the line being heard.
    line: Vec<usize>,
    /// Encoder frames since the last token (for spotting the end of a sentence).
    quiet_frames: usize,
    frames_seen: usize,
}

fn find(dir: &Path, part: &str) -> Option<PathBuf> {
    let mut list: Vec<PathBuf> = std::fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with(part) && n.to_string_lossy().ends_with(".onnx"))).collect();
    // The int8 files when there are both (smaller, as accurate for this).
    list.sort_by_key(|p| !p.to_string_lossy().contains("int8"));
    list.into_iter().next()
}

impl Recognizer {
    pub fn open(dir: &Path) -> Result<Self, String> {
        let need = |part: &str| find(dir, part).ok_or_else(|| format!("The captions model is incomplete (no {part}*.onnx in {})", dir.display()));
        let encoder = crate::segment::session(&need("encoder")?, 2)?;
        let decoder = crate::segment::session(&need("decoder")?, 1)?;
        let joiner = crate::segment::session(&need("joiner")?, 1)?;
        let text = std::fs::read_to_string(dir.join("tokens.txt")).map_err(|_| "The captions model has no tokens.txt".to_string())?;
        let mut tokens = Vec::new();
        for line in text.lines() {
            let mut p = line.rsplitn(2, ' ');
            let (Some(id), Some(sym)) = (p.next().and_then(|v| v.parse::<usize>().ok()), p.next()) else { continue };
            if tokens.len() <= id {
                tokens.resize(id + 1, String::new());
            }
            tokens[id] = sym.to_string();
        }
        let (chunk, shift) = {
            let meta = encoder.metadata().map_err(|e| e.to_string())?;
            let num = |k: &str, d: usize| meta.custom(k).ok().flatten().and_then(|v| v.parse::<usize>().ok()).unwrap_or(d);
            (num("T", 39), num("decode_chunk_len", 32))
        };
        let mut states = Vec::new();
        for input in encoder.inputs.iter().skip(1) {
            let (shape, int) = match &input.input_type {
                ort::value::ValueType::Tensor { ty, shape, .. } => (shape.iter().map(|d| if *d < 1 { 1 } else { *d as usize }).collect::<Vec<_>>(), *ty == ort::tensor::TensorElementType::Int64),
                _ => return Err(format!("Unexpected encoder input {}", input.name)),
            };
            let n: usize = shape.iter().product();
            states.push((input.name.clone(), shape, int, if int { Vec::new() } else { vec![0.0; n] }, if int { vec![0; n] } else { Vec::new() }));
        }
        let mut r = Self { encoder, decoder, joiner, tokens, states, chunk, shift, context: vec![0, 0], decoder_out: Vec::new(), frames: Vec::new(), fbank: Fbank::new(), line: Vec::new(), quiet_frames: 0, frames_seen: 0 };
        r.decoder_out = r.run_decoder()?;
        Ok(r)
    }

    fn run_decoder(&mut self) -> Result<Vec<f32>, String> {
        let y = ort::value::Tensor::from_array(([1usize, self.context.len()], self.context.clone().into_boxed_slice())).map_err(|e| e.to_string())?;
        let out = self.decoder.run(ort::inputs!["y" => y]).map_err(|e| e.to_string())?;
        let (_, v) = out[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        Ok(v.to_vec())
    }

    /// 16 kHz samples in; what happened to the line comes back.
    pub fn accept(&mut self, samples: &[f32]) -> Result<Vec<Event>, String> {
        let frames = self.fbank.push(samples);
        self.frames.extend(frames);
        let mut events = Vec::new();
        while self.frames.len() >= self.chunk {
            let x: Vec<f32> = self.frames[..self.chunk].iter().flatten().copied().collect();
            self.frames.drain(..self.shift);
            self.step(x, &mut events)?;
        }
        Ok(events)
    }

    fn step(&mut self, x: Vec<f32>, events: &mut Vec<Event>) -> Result<(), String> {
        let mut inputs: Vec<(String, ort::value::DynValue)> = Vec::with_capacity(self.states.len() + 1);
        inputs.push(("x".into(), ort::value::Tensor::from_array(([1usize, self.chunk, BINS], x.into_boxed_slice())).map_err(|e| e.to_string())?.into_dyn()));
        for (name, shape, int, f, i) in &self.states {
            let v = if *int {
                ort::value::Tensor::from_array((shape.clone(), i.clone().into_boxed_slice())).map_err(|e| e.to_string())?.into_dyn()
            } else {
                ort::value::Tensor::from_array((shape.clone(), f.clone().into_boxed_slice())).map_err(|e| e.to_string())?.into_dyn()
            };
            inputs.push((name.clone(), v));
        }
        let out = self.encoder.run(inputs).map_err(|e| e.to_string())?;
        let (shape, enc) = out[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        let (t, dim) = (shape[1] as usize, shape[2] as usize);
        let enc = enc.to_vec();
        // New caches: outputs "new_<name>".
        for (name, _, int, f, i) in &mut self.states {
            let Some(v) = out.get(&format!("new_{name}")) else { continue };
            if *int {
                *i = v.try_extract_tensor::<i64>().map_err(|e| e.to_string())?.1.to_vec();
            } else {
                *f = v.try_extract_tensor::<f32>().map_err(|e| e.to_string())?.1.to_vec();
            }
        }
        drop(out);
        let before = self.line.len();
        for k in 0..t {
            let e = ort::value::Tensor::from_array(([1usize, dim], enc[k * dim..(k + 1) * dim].to_vec().into_boxed_slice())).map_err(|e| e.to_string())?;
            let d = ort::value::Tensor::from_array(([1usize, self.decoder_out.len()], self.decoder_out.clone().into_boxed_slice())).map_err(|e| e.to_string())?;
            let out = self.joiner.run(ort::inputs!["encoder_out" => e, "decoder_out" => d]).map_err(|e| e.to_string())?;
            let (_, logits) = out[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
            let best = logits.iter().enumerate().fold((0, f32::MIN), |b, (i, v)| if *v > b.1 { (i, *v) } else { b }).0;
            drop(out);
            self.frames_seen += 1;
            if best != 0 {
                self.line.push(best);
                self.context = vec![self.context[1], best as i64];
                self.decoder_out = self.run_decoder()?;
                self.quiet_frames = 0;
            } else {
                self.quiet_frames += 1;
            }
        }
        if self.line.len() != before {
            events.push(Event::Partial(self.text()));
        }
        // The end of a sentence: words, then about a second of nothing (encoder frames are 40 ms).
        if !self.line.is_empty() && self.quiet_frames >= 25 {
            events.push(Event::Final(self.text()));
            self.line.clear();
        }
        Ok(())
    }

    /// Ends the line now (captions turned off, or a long monologue).
    pub fn finish(&mut self) -> Option<String> {
        if self.line.is_empty() {
            return None;
        }
        let t = self.text();
        self.line.clear();
        Some(t)
    }

    fn text(&self) -> String {
        let raw: String = self.line.iter().filter_map(|&i| self.tokens.get(i)).map(|t| t.replace('\u{2581}', " ")).collect();
        tidy(&raw)
    }
}

/// The model writes in capitals (it learned from audiobooks): sentence case reads better.
fn tidy(raw: &str) -> String {
    let lower = raw.trim().to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut start = true;
    for word in lower.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        let w = if word == "i" || word.starts_with("i'") { word.replacen('i', "I", 1) } else { word.to_string() };
        if start {
            let mut c = w.chars();
            if let Some(f) = c.next() {
                out.extend(f.to_uppercase());
                out.push_str(c.as_str());
            }
            start = false;
        } else {
            out.push_str(&w);
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// The line so far (it can still change).
    Partial(String),
    /// The line is done.
    Final(String),
}

// --- CEA-608 ------------------------------------------------------------------------------------

/// Roll-up (two rows) CEA-608 captions on channel 1. Words go out once they've stopped changing,
/// 32 characters a row; each finished line ends with a carriage return.
#[derive(Default)]
pub struct Cc608 {
    queue: VecDeque<[u8; 2]>,
    /// Words of the current line already sent.
    sent_words: usize,
    row_len: usize,
    started: bool,
}

fn parity(b: u8) -> u8 {
    if (b & 0x7f).count_ones() % 2 == 0 { b | 0x80 } else { b & 0x7f }
}

impl Cc608 {
    fn control(&mut self, a: u8, b: u8) {
        // Control codes go twice (decoders drop one if a copy is damaged).
        self.queue.push_back([parity(a), parity(b)]);
        self.queue.push_back([parity(a), parity(b)]);
    }

    fn chars(&mut self, text: &str) {
        let bytes: Vec<u8> = text
            .chars()
            .map(|c| match c {
                // 608's basic set is ASCII except these, which mean accented letters there.
                '*' | '\\' | '^' | '_' | '`' | '{' | '|' | '}' | '~' => b' ',
                c if c.is_ascii() && !c.is_ascii_control() => c as u8,
                'é' | 'è' | 'ê' | 'ë' => b'e',
                'á' | 'à' | 'â' | 'ä' => b'a',
                'ó' | 'ò' | 'ô' | 'ö' => b'o',
                'ú' | 'ù' | 'û' | 'ü' => b'u',
                'í' | 'ì' | 'î' | 'ï' => b'i',
                '\u{2019}' => b'\'',
                _ => b'?',
            })
            .collect();
        for pair in bytes.chunks(2) {
            self.queue.push_back([parity(pair[0]), parity(*pair.get(1).unwrap_or(&0))]);
        }
    }

    fn word(&mut self, w: &str) {
        if !self.started {
            self.control(0x14, 0x25); // roll-up, two rows
            self.control(0x14, 0x2d); // carriage return: start on a fresh row
            self.started = true;
        }
        let need = w.len() + usize::from(self.row_len > 0);
        if self.row_len > 0 && self.row_len + need > 32 {
            self.control(0x14, 0x2d);
            self.row_len = 0;
        }
        let text = if self.row_len > 0 { format!(" {w}") } else { w.to_string() };
        self.row_len += text.len();
        self.chars(&text);
    }

    /// The line so far: words that have stopped changing go out (all but the last).
    pub fn partial(&mut self, text: &str) {
        let words: Vec<&str> = text.split_whitespace().collect();
        let stable = words.len().saturating_sub(1);
        while self.sent_words < stable {
            self.word(words[self.sent_words]);
            self.sent_words += 1;
        }
    }

    /// The line is done: the rest goes out, then a new row.
    pub fn finish(&mut self, text: &str) {
        let words: Vec<&str> = text.split_whitespace().collect();
        while self.sent_words < words.len() {
            self.word(words[self.sent_words]);
            self.sent_words += 1;
        }
        if self.row_len > 0 {
            self.control(0x14, 0x2d);
            self.row_len = 0;
        }
        self.sent_words = 0;
    }

    pub fn next(&mut self) -> Option<[u8; 2]> {
        self.queue.pop_front()
    }
}

// --- The running captions ----------------------------------------------------------------------

/// A finished line, with when it was said (ms since 1970).
#[derive(Clone, Debug)]
pub struct Line {
    pub text: String,
    pub start_ms: f64,
    pub end_ms: f64,
}

#[derive(Default)]
struct State {
    on: bool,
    to_stream: bool,
    lines: VecDeque<Line>,
    partial: String,
    partial_since: f64,
    version: u64,
    cc: Cc608,
    /// The 608 pair each recent render tick carries (every stream output asks for the same tick).
    ticks: VecDeque<(u64, Option<[u8; 2]>)>,
    error: Option<String>,
    hidden: Vec<String>,
}

fn state() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(Default::default)
}

fn lock() -> std::sync::MutexGuard<'static, State> {
    state().lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

/// Words to hide (replaced by ***): whole words, any case.
fn hide(text: &str, hidden: &[String]) -> String {
    if hidden.is_empty() {
        return text.to_string();
    }
    text.split(' ')
        .map(|w| {
            let bare: String = w.chars().filter(|c| c.is_alphanumeric() || *c == '\'').collect::<String>().to_lowercase();
            if hidden.iter().any(|h| *h == bare) { "***".to_string() } else { w.to_string() }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn apply(events: Vec<Event>) {
    let mut s = lock();
    let hidden = s.hidden.clone();
    for e in events {
        match e {
            Event::Partial(t) => {
                let t = hide(&t, &hidden);
                if s.partial.is_empty() {
                    s.partial_since = now_ms();
                }
                if s.to_stream {
                    s.cc.partial(&t);
                }
                s.partial = t;
            }
            Event::Final(t) => {
                let t = hide(&t, &hidden);
                if s.to_stream {
                    s.cc.finish(&t);
                }
                let start = if s.partial_since > 0.0 { s.partial_since } else { now_ms() };
                s.lines.push_back(Line { text: t, start_ms: start, end_ms: now_ms() });
                // Kept for a recording's .srt: plenty for hours.
                while s.lines.len() > 20_000 {
                    s.lines.pop_front();
                }
                s.partial.clear();
                s.partial_since = 0.0;
            }
        }
        s.version += 1;
    }
}

/// The last `rows` lines for the Captions source (the line being heard last), and a number that
/// changes whenever they do.
pub fn text(rows: usize) -> (u64, String) {
    let s = lock();
    if !s.on {
        return (s.version, String::new());
    }
    let mut out: Vec<&str> = s.lines.iter().rev().take(rows.max(1)).map(|l| l.text.as_str()).collect();
    out.reverse();
    if !s.partial.is_empty() {
        out.push(&s.partial);
    }
    let n = out.len();
    (s.version, out[n.saturating_sub(rows.max(1))..].join("\n"))
}

/// Finished lines said since `since_ms` (for a recording's .srt).
pub fn lines_since(since_ms: f64) -> Vec<Line> {
    lock().lines.iter().filter(|l| l.end_ms >= since_ms).cloned().collect()
}

pub fn error() -> Option<String> {
    lock().error.clone()
}

/// The CEA-608 pair for a 1/30 s slot of a stream (render tick × 30 / canvas fps), None when
/// captions aren't going to the stream. Every output asking for the same slot gets the same pair,
/// so the main stream, extra destinations and each Enhanced Broadcasting track carry the same
/// captions; each output attaches it to the first frame it encodes in that slot.
pub fn cc_for_slot(slot: u64) -> Option<[u8; 2]> {
    let mut s = lock();
    if !s.on || !s.to_stream {
        return None;
    }
    if let Some((_, p)) = s.ticks.iter().find(|(t, _)| *t == slot) {
        return *p;
    }
    let pair = Some(s.cc.next().unwrap_or([0x80, 0x80]));
    s.ticks.push_back((slot, pair));
    while s.ticks.len() > 256 {
        s.ticks.pop_front();
    }
    pair
}

/// Put this slot's caption pair on a video frame about to be encoded for a stream (ATSC A/53
/// side data, which the H.264 encoders turn into an SEI message). `last` is the output's last
/// slot, so a slot is attached once. A frame without a pair this time loses last time's.
pub fn attach(frame: &mut ffmpeg_next::frame::Video, tick: u64, canvas_fps: u32, last: &mut u64) {
    use ffmpeg_next::ffi;
    let slot = tick * 30 / u64::from(canvas_fps.max(1));
    unsafe {
        ffi::av_frame_remove_side_data(frame.as_mut_ptr(), ffi::AVFrameSideDataType::AV_FRAME_DATA_A53_CC);
    }
    if slot == *last {
        return;
    }
    *last = slot;
    let Some(pair) = cc_for_slot(slot) else { return };
    unsafe {
        let sd = ffi::av_frame_new_side_data(frame.as_mut_ptr(), ffi::AVFrameSideDataType::AV_FRAME_DATA_A53_CC, 3);
        if !sd.is_null() {
            // cc_valid, NTSC field 1 (CEA-608 channel 1), then the pair.
            let d = (*sd).data;
            *d = 0xFC;
            *d.add(1) = pair[0];
            *d.add(2) = pair[1];
        }
    }
}

/// What captions are set to (from Settings).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Config {
    pub on: bool,
    /// The mixer strip to listen to.
    pub strip: String,
    pub model_dir: String,
    pub to_stream: bool,
    pub hidden: Vec<String>,
}

/// Start, change or stop captions. `subscribe` gives the worker the mixer's per-strip audio.
pub struct Runner {
    stop: Option<mpsc::Sender<()>>,
    config: Config,
}

impl Runner {
    pub fn new() -> Self {
        Self { stop: None, config: Config::default() }
    }

    pub fn running(&self) -> bool {
        self.stop.is_some()
    }

    /// Apply a config. Returns true when the worker needs the mixer's audio (newly started).
    pub fn set(&mut self, config: Config, audio: Option<(Receiver<Arc<MixBlock>>, Receiver<Arc<StemBlock>>)>) -> bool {
        {
            let mut s = lock();
            s.to_stream = config.to_stream;
            s.hidden = config.hidden.iter().map(|w| w.to_lowercase()).filter(|w| !w.is_empty()).collect();
        }
        let restart = config.on != self.config.on || config.strip != self.config.strip || config.model_dir != self.config.model_dir;
        self.config = config.clone();
        if !restart && (self.running() == config.on) {
            return false;
        }
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        {
            let mut s = lock();
            s.on = config.on;
            s.partial.clear();
            s.version += 1;
            if !config.on {
                s.error = None;
            }
        }
        if !config.on {
            return false;
        }
        let Some((mix_rx, stem_rx)) = audio else { return false };
        let (tx, rx) = mpsc::channel();
        self.stop = Some(tx);
        let cfg = config;
        let _ = std::thread::Builder::new().name("metrr-captions".into()).spawn(move || worker(cfg, mix_rx, stem_rx, rx));
        true
    }
}

impl Default for Runner {
    fn default() -> Self {
        Self::new()
    }
}

fn worker(cfg: Config, mix_rx: Receiver<Arc<MixBlock>>, stem_rx: Receiver<Arc<StemBlock>>, stop: Receiver<()>) {
    let mut rec = match Recognizer::open(Path::new(&cfg.model_dir)) {
        Ok(r) => r,
        Err(e) => {
            lock().error = Some(format!("Live captions: {e}"));
            return;
        }
    };
    lock().error = None;
    let mut down = Downsampler::default();
    loop {
        if stop.try_recv().is_ok() {
            break;
        }
        // Stems come just before their mix block; the mix block paces us.
        match mix_rx.recv_timeout(Duration::from_millis(200)) {
            Ok(_) => {}
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        let mut samples = Vec::new();
        while let Ok(stems) = stem_rx.try_recv() {
            // As heard: a muted mic captions nothing.
            let block = crate::audio::stem_samples(&stems, &cfg.strip).map(<[f32]>::to_vec).unwrap_or_else(|| vec![0.0; crate::audio::BLOCK_SAMPLES]);
            samples.extend(down.push(&block));
        }
        if samples.is_empty() {
            continue;
        }
        match rec.accept(&samples) {
            Ok(events) if !events.is_empty() => apply(events),
            Ok(_) => {}
            Err(e) => {
                lock().error = Some(format!("Live captions stopped: {e}"));
                break;
            }
        }
    }
    if let Some(t) = rec.finish() {
        apply(vec![Event::Final(t)]);
    }
}

/// 48 kHz stereo → 16 kHz mono (averaged, low-passed, every third sample).
#[derive(Default)]
struct Downsampler {
    hist: VecDeque<f32>,
    phase: usize,
}

impl Downsampler {
    fn push(&mut self, stereo48: &[f32]) -> Vec<f32> {
        // A short windowed-sinc low-pass at 7 kHz.
        const TAPS: [f32; 15] = [-0.0026, -0.0074, -0.0091, 0.0059, 0.0441, 0.1012, 0.1534, 0.1747, 0.1534, 0.1012, 0.0441, 0.0059, -0.0091, -0.0074, -0.0026];
        let mut out = Vec::with_capacity(stereo48.len() / 6 + 1);
        for fr in stereo48.chunks_exact(2) {
            self.hist.push_back((fr[0] + fr[1]) * 0.5);
            if self.hist.len() > TAPS.len() {
                self.hist.pop_front();
            }
            self.phase = (self.phase + 1) % 3;
            if self.phase == 0 && self.hist.len() == TAPS.len() {
                out.push(self.hist.iter().zip(TAPS.iter()).map(|(a, b)| a * b).sum());
            }
        }
        out
    }
}

/// Tests that switch captions on take this first (the state is shared).
#[cfg(test)]
pub static TEST_LOCK: Mutex<()> = Mutex::new(());

/// Tests elsewhere: captions on and going to streams with this text queued ("" turns them off).
#[cfg(test)]
pub fn test_feed(text: &str) {
    let mut s = lock();
    s.on = !text.is_empty();
    s.to_stream = !text.is_empty();
    s.cc = Cc608::default();
    s.ticks.clear();
    if !text.is_empty() {
        s.cc.finish(text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav16k(path: &Path) -> Vec<f32> {
        let d = std::fs::read(path).unwrap();
        // A plain 16-bit PCM WAV: find the data chunk.
        let mut i = 12;
        while i + 8 <= d.len() {
            let len = u32::from_le_bytes([d[i + 4], d[i + 5], d[i + 6], d[i + 7]]) as usize;
            if &d[i..i + 4] == b"data" {
                return d[i + 8..(i + 8 + len).min(d.len())].chunks_exact(2).map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0).collect();
            }
            i += 8 + len;
        }
        Vec::new()
    }

    #[test]
    fn fbank_frames_and_values_look_like_kaldis() {
        let mut f = Fbank::new();
        // 1 s of a 440 Hz tone at 16 kHz, in odd-sized pieces.
        let tone: Vec<f32> = (0..RATE).map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / RATE as f32).sin() * 0.5).collect();
        let mut frames = Vec::new();
        for c in tone.chunks(777) {
            frames.extend(f.push(c));
        }
        // snip_edges = false: (samples + shift/2) / shift frames once all are complete; the last
        // couple wait for audio after them.
        assert!((96..=100).contains(&frames.len()), "frames {}", frames.len());
        // The same numbers as kaldi-native-fbank (dither 0, snip_edges false, 80 bins, high -400)
        // for this tone: frame 50's loudest bin and its first values.
        let f0 = frames[50];
        let peak = f0.iter().enumerate().fold((0, f32::MIN), |b, (i, v)| if *v > b.1 { (i, *v) } else { b }).0;
        assert_eq!(peak, 14);
        for (got, want) in f0.iter().zip([-11.01f32, -10.02, -10.51, -11.61, -10.79, -9.43, -8.06, -7.6, -8.49, -7.82, -4.82, -2.87]) {
            assert!((got - want).abs() < 0.05, "{:?}", &f0[..12]);
        }
    }

    #[test]
    fn captions_get_sentence_case_and_hidden_words() {
        assert_eq!(tidy(" HELLO THERE I'M HERE "), "Hello there I'm here");
        assert_eq!(hide("Well darn it", &["darn".into()]), "Well *** it");
    }

    #[test]
    fn cea608_rolls_up_stable_words_32_a_row() {
        let mut cc = Cc608::default();
        cc.partial("hello there");
        // RU2 and CR (each twice), then "hello" (only the stable word).
        let mut got = Vec::new();
        while let Some(p) = cc.next() {
            got.push(p);
        }
        assert_eq!(&got[..4], &[[parity(0x14), parity(0x25)], [parity(0x14), parity(0x25)], [parity(0x14), parity(0x2d)], [parity(0x14), parity(0x2d)]]);
        let text: String = got[4..].iter().flat_map(|p| p.iter().map(|b| (b & 0x7f) as char)).filter(|c| *c != '\0').collect();
        assert_eq!(text, "hello");
        assert!(got.iter().flatten().all(|b| b.count_ones() % 2 == 1), "odd parity");
        cc.finish("hello there friend this line is long enough to wrap around");
        let mut rest = Vec::new();
        while let Some(p) = cc.next() {
            rest.push(p);
        }
        let crs = rest.iter().filter(|p| **p == [parity(0x14), parity(0x2d)]).count();
        assert!(crs >= 4, "a carriage return (twice) when the row fills, and at the end");
    }

    #[test]
    fn cc_pairs_go_once_per_slot_on_every_output() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        {
            let mut s = lock();
            s.on = true;
            s.to_stream = true;
            s.cc.chars("ab");
        }
        let a = cc_for_slot(500);
        assert_eq!(cc_for_slot(500), a, "the same slot, the same pair for every output");
        assert_eq!(a, Some([parity(b'a'), parity(b'b')]));
        assert_eq!(cc_for_slot(501), Some([0x80, 0x80]), "then padding");
        // At 60 fps a slot spans two frames: only the first gets the side data.
        let mut f = ffmpeg_next::frame::Video::new(ffmpeg_next::format::Pixel::NV12, 16, 16);
        let mut last = u64::MAX;
        let has = |f: &ffmpeg_next::frame::Video| unsafe { !ffmpeg_next::ffi::av_frame_get_side_data(f.as_ptr(), ffmpeg_next::ffi::AVFrameSideDataType::AV_FRAME_DATA_A53_CC).is_null() };
        attach(&mut f, 1004, 60, &mut last);
        assert!(has(&f));
        attach(&mut f, 1005, 60, &mut last);
        assert!(!has(&f), "the next frame in the same slot carries nothing");
        let mut s = lock();
        s.on = false;
        s.to_stream = false;
    }

    /// With ONNX Runtime and the model here (METRR_ORT_PATH, METRR_CAPTIONS_MODEL = its folder),
    /// the model's own test recording comes out as its words.
    #[test]
    fn recognizes_speech_when_the_model_is_here() {
        let (Some(_), Some(dir)) = (std::env::var_os("METRR_ORT_PATH"), std::env::var_os("METRR_CAPTIONS_MODEL")) else {
            eprintln!("skipped: set METRR_ORT_PATH and METRR_CAPTIONS_MODEL");
            return;
        };
        let dir = PathBuf::from(dir);
        let mut rec = Recognizer::open(&dir).expect("opens");
        let samples = wav16k(&dir.join("test_wavs/0.wav"));
        let mut text = String::new();
        let mut partials = 0;
        // 100 ms at a time, like the mixer, then a second of silence.
        for c in samples.chunks(1600).chain(std::iter::repeat_n(&[0.0f32; 1600][..], 15)) {
            for e in rec.accept(c).unwrap() {
                match e {
                    Event::Partial(_) => partials += 1,
                    Event::Final(t) => text = t,
                }
            }
        }
        if text.is_empty() {
            text = rec.finish().unwrap_or_default();
        }
        assert!(partials > 3, "words came out as it went");
        assert!(text.starts_with("After early nightfall the yellow lamps would light up here and there"), "got: {text}");
    }
}
