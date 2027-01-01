// The stream comes first (0.24): when to make room for the stream, and when not to.
const assert = require('node:assert/strict');
const { StreamGuard } = require('../app/stream-guard');

function run(guard, seconds, { dropPerSec = 0, load = 95, kbps = 6000, target = 6000, replay, start = 0, key = 'nvenc:0' }) {
  const out = [];
  let frames = guard._frames || 0;
  let dropped = guard._dropped || 0;
  for (let i = 0; i < seconds; i++) {
    frames += 60 - dropPerSec;
    dropped += dropPerSec;
    const d = guard.step({
      now: start + i * 1000,
      stream: { frames, dropped, kbps, targetKbps: target, key },
      load: load === null ? {} : { 'nvenc:0': load },
      replay: replay || [{ id: 'replay', key: 'nvenc:0' }, { id: 'replay-iso:0', key: 'nvenc:0' }],
    });
    if (d) out.push({ t: i, ...d });
  }
  guard._frames = frames;
  guard._dropped = dropped;
  return out;
}

// Dropping frames with the encoder flat out: separate sources first, then (still dropping, after the
// cool-down) the buffer. Never more than that.
{
  const g = new StreamGuard();
  const acts = run(g, 60, { dropPerSec: 3 });
  assert.deepEqual(acts.map((a) => a.action), ['drop-isos', 'stop-replay']);
  assert.ok(acts[1].t - acts[0].t >= 20, 'waits for things to settle between steps');
  assert.match(acts[0].reason, /95%/);
}
// No sources on their own: straight to stopping the buffer.
{
  const g = new StreamGuard();
  const acts = run(g, 30, { dropPerSec: 3, replay: [{ id: 'replay', key: 'nvenc:0' }] });
  assert.deepEqual(acts.map((a) => a.action), ['stop-replay']);
}
// A clean stream, a hiccup, a network problem (encoder not busy), or a buffer on another GPU: nothing.
{
  assert.deepEqual(run(new StreamGuard(), 30, {}), []);
  const hiccup = new StreamGuard();
  run(hiccup, 10, {});
  assert.deepEqual(run(hiccup, 2, { dropPerSec: 20 }).concat(run(hiccup, 20, {})), []);
  assert.deepEqual(run(new StreamGuard(), 30, { dropPerSec: 5, load: 40 }), []);
  assert.deepEqual(run(new StreamGuard(), 30, { dropPerSec: 5, replay: [{ id: 'replay', key: 'amf:0' }] }), []);
}
// No load reading (a Mac): the stream still sending its bitrate means the encoder, not the network.
{
  assert.deepEqual(run(new StreamGuard(), 30, { dropPerSec: 4, load: null, key: '', replay: [{ id: 'replay', key: '' }] }).map((a) => a.action), ['stop-replay']);
  assert.deepEqual(run(new StreamGuard(), 30, { dropPerSec: 4, load: null, kbps: 2000, key: '', replay: [{ id: 'replay', key: '' }] }), []);
}
// The stream ending starts over.
{
  const g = new StreamGuard();
  run(g, 30, { dropPerSec: 3, replay: [{ id: 'replay', key: 'nvenc:0' }] });
  assert.equal(g.step({ now: 99_000, stream: null }), null);
  assert.equal(g.level, 0);
}
console.log('stream guard tests passed');
