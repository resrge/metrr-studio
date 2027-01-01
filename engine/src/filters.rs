//! Audio filters for mixer strips, run on each 10 ms block before the volume fader:
//! gain → noise suppression → noise gate → EQ → compressor → de-esser → limiter.
//! All work on interleaved 48 kHz stereo f32.

use serde::Deserialize;

use crate::audio::{BLOCK_FRAMES, CHANNELS, SAMPLE_RATE};

#[derive(Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FiltersDesc {
    /// Pre-fader gain in dB (for quiet mics).
    pub gain_db: f32,
    pub suppress: bool,
    pub gate: GateDesc,
    pub compressor: CompressorDesc,
    pub eq: EqDesc,
    pub deesser: DeesserDesc,
    pub limiter: LimiterDesc,
    /// VST3 plugins (0.23), after the built-in filters, in order.
    pub vst: Vec<crate::vst::VstDesc>,
}

/// A voice EQ: low cut, warmth (low shelf), presence (mid peak) and air (high shelf).
#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct EqDesc {
    pub enabled: bool,
    /// High-pass below this (Hz); 0 = off.
    pub low_cut_hz: f32,
    /// Low shelf at 180 Hz (dB).
    pub low_db: f32,
    /// Peak at 3 kHz (dB): presence / clarity.
    pub mid_db: f32,
    /// High shelf at 10 kHz (dB): air.
    pub high_db: f32,
}

impl Default for EqDesc {
    fn default() -> Self {
        Self { enabled: false, low_cut_hz: 80.0, low_db: 0.0, mid_db: 0.0, high_db: 0.0 }
    }
}

/// Tames harsh "s" sounds: only the 6 kHz-and-up band is turned down, and only while it's loud.
#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DeesserDesc {
    pub enabled: bool,
    pub threshold_db: f32,
    /// Most it will turn the sibilance down by (dB).
    pub max_reduction_db: f32,
}

impl Default for DeesserDesc {
    fn default() -> Self {
        Self { enabled: false, threshold_db: -30.0, max_reduction_db: 8.0 }
    }
}

/// Never lets the strip go over the ceiling (instant attack, smooth release).
#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LimiterDesc {
    pub enabled: bool,
    pub ceiling_db: f32,
    pub release_ms: f32,
}

impl Default for LimiterDesc {
    fn default() -> Self {
        Self { enabled: false, ceiling_db: -1.0, release_ms: 80.0 }
    }
}

/// RBJ cookbook biquad, one per channel.
#[derive(Clone, Copy, Debug, Default)]
pub struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z: [[f32; 2]; 2],
}

impl Biquad {
    fn from(b: [f64; 3], a: [f64; 3]) -> Self {
        let a0 = a[0];
        Self {
            b0: (b[0] / a0) as f32,
            b1: (b[1] / a0) as f32,
            b2: (b[2] / a0) as f32,
            a1: (a[1] / a0) as f32,
            a2: (a[2] / a0) as f32,
            z: [[0.0; 2]; 2],
        }
    }

    fn w(hz: f32) -> (f64, f64, f64) {
        let w0 = std::f64::consts::TAU * f64::from(hz) / f64::from(SAMPLE_RATE);
        (w0, w0.cos(), w0.sin())
    }

    pub fn highpass(hz: f32, q: f32) -> Self {
        let (_, c, s) = Self::w(hz);
        let alpha = s / (2.0 * f64::from(q));
        Self::from([(1.0 + c) / 2.0, -(1.0 + c), (1.0 + c) / 2.0], [1.0 + alpha, -2.0 * c, 1.0 - alpha])
    }

    pub fn peak(hz: f32, q: f32, db: f32) -> Self {
        let (_, c, s) = Self::w(hz);
        let a = 10f64.powf(f64::from(db) / 40.0);
        let alpha = s / (2.0 * f64::from(q));
        Self::from([1.0 + alpha * a, -2.0 * c, 1.0 - alpha * a], [1.0 + alpha / a, -2.0 * c, 1.0 - alpha / a])
    }

    fn shelf(hz: f32, db: f32, high: bool) -> Self {
        let (_, c, s) = Self::w(hz);
        let a = 10f64.powf(f64::from(db) / 40.0);
        let alpha = s / 2.0 * std::f64::consts::SQRT_2;
        let sq = 2.0 * a.sqrt() * alpha;
        if high {
            Self::from(
                [a * ((a + 1.0) + (a - 1.0) * c + sq), -2.0 * a * ((a - 1.0) + (a + 1.0) * c), a * ((a + 1.0) + (a - 1.0) * c - sq)],
                [(a + 1.0) - (a - 1.0) * c + sq, 2.0 * ((a - 1.0) - (a + 1.0) * c), (a + 1.0) - (a - 1.0) * c - sq],
            )
        } else {
            Self::from(
                [a * ((a + 1.0) - (a - 1.0) * c + sq), 2.0 * a * ((a - 1.0) - (a + 1.0) * c), a * ((a + 1.0) - (a - 1.0) * c - sq)],
                [(a + 1.0) + (a - 1.0) * c + sq, -2.0 * ((a - 1.0) + (a + 1.0) * c), (a + 1.0) + (a - 1.0) * c - sq],
            )
        }
    }

    pub fn low_shelf(hz: f32, db: f32) -> Self {
        Self::shelf(hz, db, false)
    }

    pub fn high_shelf(hz: f32, db: f32) -> Self {
        Self::shelf(hz, db, true)
    }

    /// Same response, keeping this filter's running state (no click when settings change).
    fn retune(&mut self, other: Biquad) {
        let z = self.z;
        *self = other;
        self.z = z;
    }

    #[inline]
    pub fn run(&mut self, ch: usize, x: f32) -> f32 {
        let z = &mut self.z[ch];
        let y = self.b0 * x + z[0];
        z[0] = self.b1 * x - self.a1 * y + z[1];
        z[1] = self.b2 * x - self.a2 * y;
        y
    }
}

#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GateDesc {
    pub enabled: bool,
    /// Opens above this level (dBFS); closes 6 dB below it.
    pub threshold_db: f32,
    pub attack_ms: f32,
    pub hold_ms: f32,
    pub release_ms: f32,
}

impl Default for GateDesc {
    fn default() -> Self {
        Self { enabled: false, threshold_db: -40.0, attack_ms: 5.0, hold_ms: 200.0, release_ms: 150.0 }
    }
}

#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CompressorDesc {
    pub enabled: bool,
    pub threshold_db: f32,
    pub ratio: f32,
    pub attack_ms: f32,
    pub release_ms: f32,
    pub makeup_db: f32,
}

impl Default for CompressorDesc {
    fn default() -> Self {
        Self { enabled: false, threshold_db: -18.0, ratio: 4.0, attack_ms: 6.0, release_ms: 60.0, makeup_db: 0.0 }
    }
}

fn db_to_gain(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

fn gain_to_db(g: f32) -> f32 {
    20.0 * g.max(1e-9).log10()
}

/// One-pole smoothing coefficient for a time constant in ms (per sample).
fn coeff(ms: f32) -> f32 {
    if ms <= 0.0 {
        0.0
    } else {
        (-1.0 / (ms * 0.001 * SAMPLE_RATE as f32)).exp()
    }
}

/// Running filter state for one strip.
pub struct FilterChain {
    desc: FiltersDesc,
    denoise: Option<[Box<nnnoiseless::DenoiseState<'static>>; 2]>,
    scratch_in: Vec<f32>,
    scratch_out: Vec<f32>,
    // Gate
    gate_env: f32,
    gate_gain: f32,
    gate_open: bool,
    gate_hold: f32,
    // Compressor
    comp_env_db: f32,
    // EQ: low cut, low shelf, mid peak, high shelf
    eq: [Biquad; 4],
    // De-esser: a two-stage low-pass per channel (highs = input − lows, so the split sums back
    // exactly), and the sibilance envelope
    ess_lp: [[f32; 2]; CHANNELS],
    ess_env: f32,
    ess_gain: f32,
    // Limiter
    lim_gain: f32,
    /// VST3 plugins (each in its helper process).
    vst: Vec<std::sync::Arc<crate::vst::Slot>>,
}

impl FilterChain {
    pub fn new(desc: FiltersDesc) -> Self {
        let mut c = Self {
            desc: FiltersDesc::default(),
            denoise: None,
            scratch_in: vec![0.0; BLOCK_FRAMES],
            scratch_out: vec![0.0; BLOCK_FRAMES],
            gate_env: 0.0,
            gate_gain: 0.0,
            gate_open: false,
            gate_hold: 0.0,
            comp_env_db: -120.0,
            eq: [Biquad::default(); 4],
            ess_lp: [[0.0; 2]; CHANNELS],
            ess_env: 0.0,
            ess_gain: 1.0,
            lim_gain: 1.0,
            vst: Vec::new(),
        };
        c.configure(desc);
        c
    }

    /// Change settings, keeping running state (no clicks when a slider moves).
    pub fn configure(&mut self, desc: FiltersDesc) {
        if desc.suppress && self.denoise.is_none() {
            self.denoise = Some([nnnoiseless::DenoiseState::new(), nnnoiseless::DenoiseState::new()]);
        } else if !desc.suppress {
            self.denoise = None;
        }
        if !desc.gate.enabled {
            self.gate_gain = 1.0;
        }
        let e = &desc.eq;
        let tuned = [
            Biquad::highpass(e.low_cut_hz.clamp(20.0, 400.0), 0.707),
            Biquad::low_shelf(180.0, e.low_db.clamp(-15.0, 15.0)),
            Biquad::peak(3000.0, 1.0, e.mid_db.clamp(-15.0, 15.0)),
            Biquad::high_shelf(10000.0, e.high_db.clamp(-15.0, 15.0)),
        ];
        for (f, t) in self.eq.iter_mut().zip(tuned) {
            f.retune(t);
        }
        // The same plugin (by id) keeps running; new ones start, removed ones stop.
        self.vst = desc.vst.iter().filter(|v| v.enabled && !v.path.is_empty() && !v.id.is_empty()).map(crate::vst::slot).collect();
        self.desc = desc;
    }

    pub fn is_active(&self) -> bool {
        let d = &self.desc;
        d.gain_db != 0.0 || d.suppress || d.gate.enabled || d.compressor.enabled || d.eq.enabled || d.deesser.enabled || d.limiter.enabled || !self.vst.is_empty()
    }

    /// Filter one interleaved stereo block in place.
    pub fn process(&mut self, block: &mut [f32]) {
        if !self.is_active() {
            return;
        }
        if self.desc.gain_db != 0.0 {
            let g = db_to_gain(self.desc.gain_db);
            for v in block.iter_mut() {
                *v *= g;
            }
        }
        if let Some(states) = self.denoise.as_mut() {
            let frames = block.len() / CHANNELS;
            if frames == nnnoiseless::DenoiseState::FRAME_SIZE {
                for (ch, state) in states.iter_mut().enumerate() {
                    // RNNoise works on 16-bit-scaled samples.
                    for i in 0..frames {
                        self.scratch_in[i] = block[i * CHANNELS + ch] * 32768.0;
                    }
                    state.process_frame(&mut self.scratch_out, &self.scratch_in);
                    for i in 0..frames {
                        block[i * CHANNELS + ch] = (self.scratch_out[i] / 32768.0).clamp(-1.0, 1.0);
                    }
                }
            }
        }
        if self.desc.gate.enabled {
            self.gate(block);
        }
        if self.desc.eq.enabled {
            self.equalize(block);
        }
        if self.desc.compressor.enabled {
            self.compress(block);
        }
        if self.desc.deesser.enabled {
            self.deess(block);
        }
        if self.desc.limiter.enabled {
            self.limit(block);
        }
        for v in &self.vst {
            v.process(block);
        }
    }

    /// How late its VST plugins make the sound, in frames (the ones running now).
    pub fn latency_frames(&self) -> usize {
        self.vst.iter().map(|v| v.latency() as usize).sum()
    }

    fn equalize(&mut self, block: &mut [f32]) {
        let low_cut = self.desc.eq.low_cut_hz > 0.0;
        let active = [low_cut, self.desc.eq.low_db != 0.0, self.desc.eq.mid_db != 0.0, self.desc.eq.high_db != 0.0];
        for frame in block.chunks_exact_mut(CHANNELS) {
            for (ch, v) in frame.iter_mut().enumerate() {
                let mut x = *v;
                for (f, on) in self.eq.iter_mut().zip(active) {
                    if on {
                        x = f.run(ch, x);
                    }
                }
                *v = x;
            }
        }
    }

    fn deess(&mut self, block: &mut [f32]) {
        let d = &self.desc.deesser;
        let threshold = db_to_gain(d.threshold_db);
        let floor = db_to_gain(-d.max_reduction_db.clamp(0.0, 24.0));
        let (env_att, env_rel) = (1.0 - coeff(1.0), 1.0 - coeff(60.0));
        let (g_att, g_rel) = (1.0 - coeff(2.0), 1.0 - coeff(80.0));
        for frame in block.chunks_exact_mut(CHANNELS) {
            // One-pole low-pass at ~4.5 kHz, twice.
            let a = 1.0 - (-std::f32::consts::TAU * 4500.0 / SAMPLE_RATE as f32).exp();
            let mut highs = [0.0f32; CHANNELS];
            let mut level = 0.0f32;
            for ch in 0..CHANNELS {
                let lp = &mut self.ess_lp[ch];
                lp[0] += (frame[ch] - lp[0]) * a;
                lp[1] += (lp[0] - lp[1]) * a;
                highs[ch] = frame[ch] - lp[1];
                level = level.max(highs[ch].abs());
            }
            let k = if level > self.ess_env { env_att } else { env_rel };
            self.ess_env += (level - self.ess_env) * k;
            let target = if self.ess_env > threshold { (threshold / self.ess_env).max(floor) } else { 1.0 };
            let k = if target < self.ess_gain { g_att } else { g_rel };
            self.ess_gain += (target - self.ess_gain) * k;
            // Split: lows pass untouched, the sibilance band is turned down.
            for ch in 0..CHANNELS {
                let low = frame[ch] - highs[ch];
                frame[ch] = low + highs[ch] * self.ess_gain;
            }
        }
    }

    fn limit(&mut self, block: &mut [f32]) {
        let ceiling = db_to_gain(self.desc.limiter.ceiling_db.clamp(-24.0, 0.0));
        let release = 1.0 - coeff(self.desc.limiter.release_ms.max(5.0));
        for frame in block.chunks_exact_mut(CHANNELS) {
            let level = frame.iter().fold(0.0f32, |m, v| m.max(v.abs()));
            let needed = if level * self.lim_gain > ceiling { ceiling / level } else { 1.0 };
            self.lim_gain = if needed < self.lim_gain { needed } else { self.lim_gain + (1.0f32.min(needed) - self.lim_gain) * release };
            for v in frame.iter_mut() {
                *v = (*v * self.lim_gain).clamp(-ceiling, ceiling);
            }
        }
    }

    fn gate(&mut self, block: &mut [f32]) {
        let g = &self.desc.gate;
        let open_at = db_to_gain(g.threshold_db);
        let close_at = db_to_gain(g.threshold_db - 6.0);
        let env_release = coeff(20.0);
        let attack = 1.0 - coeff(g.attack_ms.max(0.1));
        let release = 1.0 - coeff(g.release_ms.max(1.0));
        let hold = g.hold_ms.max(0.0) * 0.001 * SAMPLE_RATE as f32;
        for frame in block.chunks_exact_mut(CHANNELS) {
            let level = frame.iter().fold(0.0f32, |m, v| m.max(v.abs()));
            self.gate_env = if level > self.gate_env { level } else { self.gate_env * env_release + level * (1.0 - env_release) };
            if self.gate_env >= open_at {
                self.gate_open = true;
                self.gate_hold = hold;
            } else if self.gate_env < close_at {
                if self.gate_hold > 0.0 {
                    self.gate_hold -= 1.0;
                } else {
                    self.gate_open = false;
                }
            }
            let target = if self.gate_open { 1.0 } else { 0.0 };
            let rate = if target > self.gate_gain { attack } else { release };
            self.gate_gain += (target - self.gate_gain) * rate;
            for v in frame.iter_mut() {
                *v *= self.gate_gain;
            }
        }
    }

    fn compress(&mut self, block: &mut [f32]) {
        let c = &self.desc.compressor;
        let attack = coeff(c.attack_ms.max(0.1));
        let release = coeff(c.release_ms.max(1.0));
        let slope = 1.0 - 1.0 / c.ratio.max(1.0);
        let makeup = db_to_gain(c.makeup_db);
        for frame in block.chunks_exact_mut(CHANNELS) {
            let level_db = gain_to_db(frame.iter().fold(0.0f32, |m, v| m.max(v.abs())));
            let k = if level_db > self.comp_env_db { attack } else { release };
            self.comp_env_db = level_db + (self.comp_env_db - level_db) * k;
            let over = self.comp_env_db - c.threshold_db;
            let reduce_db = if over > 0.0 { over * slope } else { 0.0 };
            let g = db_to_gain(-reduce_db) * makeup;
            for v in frame.iter_mut() {
                *v *= g;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(amp: f32, blocks: usize) -> Vec<Vec<f32>> {
        let mut t = 0usize;
        (0..blocks)
            .map(|_| {
                let mut b = vec![0.0; BLOCK_FRAMES * CHANNELS];
                for f in b.chunks_exact_mut(CHANNELS) {
                    let v = (t as f32 * 440.0 * std::f32::consts::TAU / SAMPLE_RATE as f32).sin() * amp;
                    f.fill(v);
                    t += 1;
                }
                b
            })
            .collect()
    }

    fn peak(b: &[f32]) -> f32 {
        b.iter().fold(0.0f32, |m, v| m.max(v.abs()))
    }

    #[test]
    fn off_is_untouched() {
        let mut c = FilterChain::new(FiltersDesc::default());
        let mut b = tone(0.5, 1).remove(0);
        let before = b.clone();
        c.process(&mut b);
        assert_eq!(b, before);
    }

    #[test]
    fn gain_scales() {
        let mut c = FilterChain::new(FiltersDesc { gain_db: 6.0, ..Default::default() });
        let mut b = tone(0.25, 1).remove(0);
        c.process(&mut b);
        assert!((peak(&b) - 0.25 * db_to_gain(6.0)).abs() < 0.01);
    }

    #[test]
    fn gate_mutes_quiet_and_passes_loud() {
        let desc = FiltersDesc { gate: GateDesc { enabled: true, ..Default::default() }, ..Default::default() };
        let mut c = FilterChain::new(desc);
        // -60 dBFS hiss: closed.
        let mut last = 1.0;
        for mut b in tone(0.001, 30) {
            c.process(&mut b);
            last = peak(&b);
        }
        assert!(last < 0.0001, "quiet signal should be gated, got {last}");
        // -6 dBFS: opens.
        for mut b in tone(0.5, 10) {
            c.process(&mut b);
            last = peak(&b);
        }
        assert!(last > 0.45, "loud signal should pass, got {last}");
    }

    #[test]
    fn compressor_reduces_loud_peaks() {
        let desc = FiltersDesc {
            compressor: CompressorDesc { enabled: true, threshold_db: -20.0, ratio: 4.0, ..Default::default() },
            ..Default::default()
        };
        let mut c = FilterChain::new(desc);
        let mut last = 0.0;
        for mut b in tone(1.0, 50) {
            c.process(&mut b);
            last = peak(&b);
        }
        // 0 dBFS in, 20 dB over a 4:1 threshold → 15 dB reduction → about -15 dBFS out.
        let out_db = gain_to_db(last);
        assert!((out_db + 15.0).abs() < 1.5, "expected about -15 dBFS, got {out_db}");
    }

    #[test]
    fn suppression_quiets_noise() {
        let mut c = FilterChain::new(FiltersDesc { suppress: true, ..Default::default() });
        let mut seed = 1u32;
        let mut out_energy = 0.0;
        let mut in_energy = 0.0;
        for i in 0..100 {
            let mut b: Vec<f32> = (0..BLOCK_FRAMES * CHANNELS)
                .map(|_| {
                    seed ^= seed << 13;
                    seed ^= seed >> 17;
                    seed ^= seed << 5;
                    (seed as f32 / u32::MAX as f32 - 0.5) * 0.1
                })
                .collect();
            if i >= 50 {
                in_energy += b.iter().map(|v| v * v).sum::<f32>();
            }
            c.process(&mut b);
            if i >= 50 {
                out_energy += b.iter().map(|v| v * v).sum::<f32>();
            }
        }
        assert!(out_energy < in_energy * 0.5, "white noise should be suppressed: {out_energy} vs {in_energy}");
    }

    #[test]
    fn limiter_holds_the_ceiling() {
        let mut c = FilterChain::new(FiltersDesc { gain_db: 12.0, limiter: LimiterDesc { enabled: true, ceiling_db: -3.0, ..Default::default() }, ..Default::default() });
        for mut b in tone(0.8, 20) {
            c.process(&mut b);
            assert!(peak(&b) <= db_to_gain(-3.0) + 1e-4, "{}", peak(&b));
        }
    }

    #[test]
    fn low_cut_removes_rumble_and_keeps_voice() {
        let run = |hz: f32| {
            let mut c = FilterChain::new(FiltersDesc { eq: EqDesc { enabled: true, low_cut_hz: 120.0, ..Default::default() }, ..Default::default() });
            let mut t = 0usize;
            let mut last = 0.0;
            for _ in 0..30 {
                let mut b = vec![0.0; BLOCK_FRAMES * CHANNELS];
                for f in b.chunks_exact_mut(CHANNELS) {
                    f.fill((t as f32 * hz * std::f32::consts::TAU / SAMPLE_RATE as f32).sin() * 0.5);
                    t += 1;
                }
                c.process(&mut b);
                last = peak(&b);
            }
            last
        };
        assert!(run(30.0) < 0.1, "30 Hz rumble = {}", run(30.0));
        assert!(run(1000.0) > 0.45, "1 kHz voice = {}", run(1000.0));
    }

    #[test]
    fn deesser_turns_down_only_the_highs() {
        let run = |hz: f32| {
            let mut c = FilterChain::new(FiltersDesc { deesser: DeesserDesc { enabled: true, threshold_db: -30.0, max_reduction_db: 10.0 }, ..Default::default() });
            let mut t = 0usize;
            let mut last = 0.0;
            for _ in 0..30 {
                let mut b = vec![0.0; BLOCK_FRAMES * CHANNELS];
                for f in b.chunks_exact_mut(CHANNELS) {
                    f.fill((t as f32 * hz * std::f32::consts::TAU / SAMPLE_RATE as f32).sin() * 0.5);
                    t += 1;
                }
                c.process(&mut b);
                last = peak(&b);
            }
            last
        };
        assert!(run(8000.0) < 0.25, "8 kHz 's' = {}", run(8000.0));
        assert!(run(500.0) > 0.45, "500 Hz voice = {}", run(500.0));
    }
}
