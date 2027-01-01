// Save Clip (0.23): clip folders, the project Metrr Cut reads, suite.json.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Clips, ClipHistory, writeSuite, freshFolder } = require('../app/clips');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'metrr-clips-'));

  // suite.json: written under Metrr/, keeps what other apps put there.
  const appData = path.join(tmp, 'appdata');
  fs.mkdirSync(path.join(appData, 'Metrr'), { recursive: true });
  fs.writeFileSync(path.join(appData, 'Metrr', 'suite.json'), JSON.stringify({ cutVersion: '1.0.0' }));
  const suite = writeSuite(appData, { clipsFolder: 'C:\\Clips', remotePort: 4466, studioVersion: '0.23.0' });
  assert.deepEqual(JSON.parse(fs.readFileSync(suite, 'utf8')), { cutVersion: '1.0.0', clipsFolder: 'C:\\Clips', remotePort: 4466, studioVersion: '0.23.0' });

  // Folder names don't collide.
  fs.mkdirSync(path.join(tmp, 'Clip X'));
  assert.equal(path.basename(freshFolder(tmp, 'Clip X')), 'Clip X (2)');

  // Scene history: what was showing at the clip's start lands at time zero.
  const h = new ClipHistory(null);
  h.rec.startedAt = 1_000_000;
  h.rec.timeline = [
    { t: 0, scene: 'a', items: [] },
    { t: 50, scene: 'b', items: [] },
    { t: 95, scene: 'c', items: [] },
    { t: 200, scene: 'd', items: [] },
  ];
  const w = h.window(h.rec.timeline, 1_000_000 + 60_000, 40);
  assert.deepEqual(w.map((e) => [e.scene, e.t]), [['b', 0], ['c', 35]]);

  // Saving: every replay buffer written over the same ticks; the project says how they line up.
  const asked = [];
  const engine = {
    getStatus: () => ({ sources: [] }),
    saveClip: async (items, seconds) => {
      asked.push({ items, seconds });
      for (const it of items) {
        fs.mkdirSync(path.dirname(it.path), { recursive: true });
        fs.writeFileSync(it.path, 'x');
      }
      return {
        fromTick: 1000,
        toTick: 1600,
        fps: 60,
        files: [
          { id: 'replay', path: items[0].path, firstTick: 960, frames: 641 },
          { id: 'replay-iso:0', path: items[1].path, firstTick: 940, frames: 661 },
        ],
      };
    },
  };
  const saved = [];
  const clips = new Clips({
    engine: () => engine,
    settings: () => ({ canvasWidth: 2560, canvasHeight: 1440, fps: 60, replay: { seconds: 120 } }),
    folder: () => path.join(tmp, 'Clips'),
    history: h,
    replays: () => ({
      program: { id: 'replay', stems: [{ id: 'mic', name: 'Mic/Aux' }, { id: 'hdmi', name: 'Elgato 4K S' }], tracks: [0] },
      isos: [{ outputId: 'replay-iso:0', id: 'cam1', key: 'k', name: 'Elgato 4K S', type: 'camera', source: { type: 'camera', device: 'e' }, audio: { id: 'hdmi', name: 'Elgato 4K S' } }],
    }),
    sceneNames: () => ({ a: 'Gaming' }),
    twitch: { marker: async () => 'm1', clip: async () => { throw new Error('offline'); } },
    onSaved: (clip, source) => saved.push({ clip, source }),
  });
  const r = await clips.save({ seconds: 10, label: 'clutch', twitchMarker: true, twitchClip: true, source: 'deck' });
  assert.equal(asked[0].seconds, 10);
  assert.ok(asked[0].items[1].path.endsWith(path.join('sources', 'Elgato 4K S.mkv')));
  assert.ok(/^Clip \d{4}-\d\d-\d\d \d\d-\d\d-\d\d$/.test(path.basename(r.folder)));
  assert.ok(fs.existsSync(path.join(r.folder, `${path.basename(r.folder)}.mp4`)));
  assert.ok(!fs.existsSync(path.join(r.folder, 'project.metrr.json.tmp')), 'renamed into place');
  const p = JSON.parse(fs.readFileSync(path.join(r.folder, 'project.metrr.json'), 'utf8'));
  assert.equal(p.format, 'metrr-editable');
  assert.equal(p.version, 1);
  assert.equal(p.kind, 'clip');
  assert.deepEqual(p.program.audio.map((a) => a.name), ['Mix: Track 1', 'Mic/Aux', 'Elgato 4K S']);
  assert.equal(p.clip.inFrame, 40, 'tick 1000 is frame 40 of a file starting at tick 960');
  assert.equal(p.clip.outFrame, 640);
  assert.equal(p.clip.label, 'clutch');
  assert.equal(p.clip.source, 'deck');
  assert.equal(p.clip.requestedSeconds, 10);
  assert.deepEqual({ markerId: p.clip.twitch.markerId, clipUrl: p.clip.twitch.clipUrl }, { markerId: 'm1', clipUrl: null });
  assert.equal(p.clip.twitch.clipError, 'offline');
  assert.equal(p.sources[0].offsetFrames, -20, 'the source file starts 20 frames before the program file');
  assert.equal(p.sources[0].file, 'sources/Elgato 4K S.mkv');
  assert.equal(p.sources[0].audioStrip, 'hdmi');
  assert.ok(fs.existsSync(path.join(r.folder, 'timeline.otio')));
  assert.deepEqual(saved[0], { clip: { folder: r.folder, label: 'clutch', seconds: 10, editable: true }, source: 'deck' });

  // "after": waits, then asks for the seconds before and after the press.
  const t0 = Date.now();
  await clips.save({ seconds: 5, after: 1, twitchMarker: false });
  assert.ok(Date.now() - t0 >= 950, 'waited for the seconds after the press');
  assert.equal(asked[1].seconds, 6);

  // Buffer off: a clear error, not a silent failure.
  const off = new Clips({ engine: () => null, settings: () => ({}), folder: () => tmp, replays: () => null });
  await assert.rejects(() => off.save({}), /Replay buffer is off/);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('clips tests passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
