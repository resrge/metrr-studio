// The stream comes first (0.24). When the stream drops frames because its encoder is flat out, and
// the replay buffer is encoding on that same GPU, Metrr makes room before viewers notice: first the
// buffer's separate sources stop, then (if that wasn't enough) the buffer itself, with a message each
// time. It never touches the stream or a recording.
//
// Pure decision-making, fed one sample a second; main.js does what it says.

const WINDOW = 5; // seconds of samples judged together
const COOLDOWN_MS = 20_000; // after acting, give the encoder time to settle before acting again

class StreamGuard {
  constructor() {
    this.reset();
  }

  reset() {
    this.last = null;
    this.deltas = [];
    this.badFor = 0;
    this.level = 0; // 0 nothing done, 1 separate sources stopped, 2 buffer stopped
    this.actedAt = 0;
  }

  /**
   * One sample:
   * { now, stream: { frames, dropped, kbps, targetKbps, key } | null,
   *   load: { [key]: percent } (Windows only; keys like "nvenc:0"),
   *   replay: [{ id, key }] (the buffer and its separate sources running now) }
   * → null, or { action: 'drop-isos' | 'stop-replay', reason }
   */
  step(sample) {
    const st = sample.stream;
    if (!st) {
      this.reset();
      return null;
    }
    if (this.last && st.frames >= this.last.frames && st.dropped >= this.last.dropped) {
      this.deltas.push({ frames: st.frames - this.last.frames, dropped: st.dropped - this.last.dropped });
      if (this.deltas.length > WINDOW) this.deltas.shift();
    } else if (this.last) {
      this.deltas = []; // the stream restarted
    }
    this.last = { frames: st.frames, dropped: st.dropped };
    if (this.deltas.length < WINDOW) return null;

    const frames = this.deltas.reduce((a, d) => a + d.frames, 0);
    const dropped = this.deltas.reduce((a, d) => a + d.dropped, 0);
    const dropping = dropped >= 5 && dropped >= (frames + dropped) * 0.02;
    this.badFor = dropping ? this.badFor + 1 : 0;
    if (this.badFor < 3) return null; // a few seconds in a row, not one hiccup

    // Is it the encoder? Where Windows says how busy the GPU's encoder is, it has to be nearly flat
    // out; elsewhere, the stream still sending close to its bitrate means the network is fine.
    const pct = sample.load && st.key in sample.load ? sample.load[st.key] : null;
    const encoderBound = pct !== null ? pct >= 85 : st.targetKbps > 0 && st.kbps >= st.targetKbps * 0.8;
    if (!encoderBound) return null;

    const sharing = (sample.replay || []).filter((r) => r.key === st.key);
    if (!sharing.length) return null;
    if (sample.now - this.actedAt < COOLDOWN_MS) return null;

    const isos = sharing.filter((r) => r.id.startsWith('replay-iso'));
    const why = pct !== null ? `its encoder is at ${Math.round(pct)}%` : 'its encoder is falling behind';
    if (this.level < 1 && isos.length) {
      this.level = 1;
      this.actedAt = sample.now;
      this.badFor = 0;
      return { action: 'drop-isos', reason: `The stream was dropping frames (${dropped} in ${WINDOW} s) and ${why}.` };
    }
    if (this.level < 2 && sharing.some((r) => r.id === 'replay')) {
      this.level = 2;
      this.actedAt = sample.now;
      this.badFor = 0;
      return { action: 'stop-replay', reason: `The stream was still dropping frames (${dropped} in ${WINDOW} s) and ${why}.` };
    }
    return null;
  }
}

module.exports = { StreamGuard };
