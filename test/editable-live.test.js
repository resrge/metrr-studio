// Editable recording, sources recorded only while they're on the program (0.20.1).
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EditableRecording, liveSpans } = require('../app/editable-recording');

(async () => {
  const cam = { type: 'camera', device: 'Cam' };
  const item = (visible) => ({ id: 'cam', name: 'Camera', source: cam, transform: { x: 0, y: 0, scaleX: 1, scaleY: 1 }, visible });
  // Gameplay (with the camera) 0–10 s, BRB (no camera) 10–20 s, Gameplay again 20–30 s, camera hidden 25–30 s.
  const project = {
    timeline: [
      { t: 0, scene: 'game', items: [item(true)] },
      { t: 10, scene: 'brb', items: [] },
      { t: 20, scene: 'game', items: [item(true)] },
      { t: 25, scene: 'game', items: [item(false)] },
    ],
  };
  assert.deepEqual(liveSpans(project, { source: cam, offsetFrames: 0 }, 60, 1800), [[0, 600], [1200, 1500]]);
  // the file starts 2 s in (camera warming up)
  assert.deepEqual(liveSpans(project, { source: cam, offsetFrames: 120 }, 60, 1800), [[120, 600], [1200, 1500]]);
  // the same camera shown in two scenes back to back: one stretch
  const twoScenes = { timeline: [{ t: 0, scene: 'a', items: [item(true)] }, { t: 5, scene: 'b', items: [{ ...item(true), id: 'x' }] }] };
  assert.deepEqual(liveSpans(twoScenes, { source: cam, offsetFrames: 0 }, 60, 900), [[0, 900]]);

  // The whole recording: the option reaches the engine, and the timeline export has one clip per stretch.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metrr-live-'));
  const outputs = new Map();
  const started = [];
  const engine = {
    startOutput: async (o) => {
      started.push(o);
      fs.mkdirSync(path.dirname(o.path), { recursive: true });
      fs.writeFileSync(o.path, 'x');
      outputs.set(o.id, { id: o.id, state: 'running', startTick: 100, frames: 600 });
    },
    stopOutput: async (id) => outputs.get(id),
    getStatus: () => ({ fps: 60, canvasWidth: 1920, canvasHeight: 1080, outputs: [...outputs.values()], sources: [{ id: 'cam', width: 1280, height: 720 }] }),
  };
  const collection = { current: 'game', scenes: [{ id: 'game', items: [{ ...item(true), iso: true }] }, { id: 'brb', items: [] }] };
  for (const [onlyLive, expect] of [[undefined, true], [false, false]]) {
    started.length = 0;
    outputs.clear();
    const file = path.join(dir, `Rec-${expect}.mp4`);
    const rec = new EditableRecording({ engine, folder: dir, file, settings: { fps: 60, recordTracks: [0], ...(onlyLive === undefined ? {} : { editableOnlyLive: onlyLive }) }, collection, audio: { sources: [] } });
    await rec.start((stems) => engine.startOutput({ id: 'record', path: file, stems }), () => {});
    const iso = started.find((o) => o.id.startsWith('iso'));
    assert.equal(iso.onlyLive, expect, 'on by default');
    rec.timeline = project.timeline.map((e) => ({ ...e }));
    rec.startedAt = Date.now() - 30000;
    const p = await rec.stop({ game: 'Gameplay', brb: 'BRB' });
    assert.equal(p.sources[0].onlyLive, expect);
    const otio = JSON.parse(fs.readFileSync(path.join(dir, 'timeline.otio'), 'utf8'));
    const camTrack = otio.tracks.children.find((t) => t.name === 'Camera');
    const kinds = camTrack.children.map((c) => c.OTIO_SCHEMA.split('.')[0]);
    if (expect) {
      assert.deepEqual(kinds, ['Clip', 'Gap', 'Clip'], 'BRB is a gap; the hidden end is left off');
      assert.equal(camTrack.children[0].source_range.duration.value, 600);
      assert.equal(camTrack.children[1].source_range.duration.value, 600);
      assert.equal(camTrack.children[2].source_range.start_time.value, 1200, 'the file keeps program time');
      assert.equal(camTrack.children[2].source_range.duration.value, 300);
    } else {
      assert.deepEqual(kinds, ['Clip'], 'recorded the whole time: one clip');
    }
  }
  console.log('editable live tests passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
