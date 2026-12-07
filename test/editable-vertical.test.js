// Editable recording with the vertical canvas: one folder, two projects sharing the sources.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EditableRecording, VERTICAL_PROJECT, fitWidth } = require('../app/editable-recording');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metrr-edit-'));
  const outputs = new Map();
  const engine = {
    startOutput: async (o) => {
      fs.mkdirSync(path.dirname(o.path), { recursive: true });
      fs.writeFileSync(o.path, 'x');
      outputs.set(o.id, { id: o.id, state: 'running', startTick: o.id === 'record-v' ? 102 : o.id.startsWith('iso') ? 130 : 100, frames: 600, vertical: o.vertical, stems: o.stems });
    },
    stopOutput: async (id) => outputs.get(id),
    getStatus: () => ({ fps: 60, canvasWidth: 1920, canvasHeight: 1080, outputs: [...outputs.values()], sources: [{ id: 'cam', width: 1920, height: 1080 }] }),
  };
  const cam = { type: 'camera', device: 'Cam' };
  const collection = {
    current: 's1',
    vertical: { enabled: true, width: 1080, height: 1920 },
    scenes: [{ id: 's1', items: [
      { id: 'cam', name: 'Camera', source: cam, transform: { x: 1200, y: 600, scaleX: 0.3, scaleY: 0.3 }, visible: true, iso: true,
        vertical: { transform: { x: 0, y: 960, scaleX: 0.5625, scaleY: 0.5625 }, visible: true } },
      { id: 'logo', name: 'Logo', source: { type: 'color', color: '#fff', width: 100, height: 100 }, transform: { x: 100, y: 100, scaleX: 1, scaleY: 1 }, visible: true },
      { id: 'tick', name: 'Ticker', source: { type: 'color', color: '#000', width: 1920, height: 60 }, transform: { x: 0, y: 1020, scaleX: 1, scaleY: 1 }, visible: true, vertical: { transform: { x: 0, y: 0, scaleX: 1, scaleY: 1 }, visible: false } },
    ] }],
  };
  const audio = { sources: [{ id: 'mic', name: 'Mic', kind: 'input' }] };
  const file = path.join(dir, 'Rec.mp4');
  const verticalFile = path.join(dir, 'Rec (vertical).mp4');
  const rec = new EditableRecording({ engine, folder: dir, file, settings: { fps: 60, recordTracks: [0] }, collection, audio, verticalFile });
  const skipped = await rec.start((stems) => engine.startOutput({ id: 'record', path: file, stems }), (stems) => engine.startOutput({ id: 'record-v', path: verticalFile, vertical: true, stems }));
  assert.deepEqual(skipped, []);
  assert.ok(outputs.get('record-v').vertical && outputs.get('record-v').stems.length === 1, 'vertical has the same audio tracks');
  const main = await rec.stop({ s1: 'Gameplay' });
  assert.equal(main.variants.vertical, VERTICAL_PROJECT);
  const v = JSON.parse(fs.readFileSync(path.join(dir, VERTICAL_PROJECT), 'utf8'));
  assert.equal(v.variant, 'vertical');
  assert.deepEqual([v.canvas.width, v.canvas.height], [1080, 1920]);
  assert.equal(v.program.file, 'Rec (vertical).mp4');
  assert.equal(v.sources.length, 1, 'shares the camera file');
  assert.equal(v.sources[0].file, main.sources[0].file);
  assert.equal(v.sources[0].offsetFrames, main.sources[0].offsetFrames - 2, 'lined up with the vertical file');
  const items = Object.fromEntries(v.timeline[0].items.map((i) => [i.id, i]));
  assert.deepEqual(items.cam.transform, { x: 0, y: 960, scaleX: 0.5625, scaleY: 0.5625 }, 'own vertical place');
  assert.deepEqual(items.logo.transform, fitWidth({ x: 100, y: 100, scaleX: 1, scaleY: 1 }, { width: 1920, height: 1080 }, { width: 1080, height: 1920 }), 'follows main layout');
  assert.equal(items.tick.visible, false, 'hidden from vertical');
  assert.ok(!('vertical' in items.cam), 'no leftover vertical field');
  assert.ok(fs.existsSync(path.join(dir, 'timeline-vertical.otio')));
  // Main project is untouched by the vertical layout.
  assert.equal(main.timeline[0].items.find((i) => i.id === 'tick').visible, true);
  console.log('editable vertical ok');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
