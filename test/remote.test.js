// Remote control server: sign-in, commands, state pushes, wrong passwords.
const assert = require('node:assert');
const { RemoteServer } = require('../app/remote-server');
const { EditableRecording } = require('../app/editable-recording');

(async () => {
  if (typeof WebSocket === 'undefined') {
    console.log('remote tests skipped (needs Node 22+ for its built-in WebSocket)');
    process.exit(0);
  }
  const handled = [];
  let state = { scenes: [{ id: 's1', name: 'Gameplay' }] };
  const server = new RemoteServer({
    handle: async (cmd) => {
      handled.push(cmd.op);
      if (cmd.op === 'fail') throw new Error('nope');
      return { did: cmd.op };
    },
    state: () => state,
    info: { app: 'Metrr Studio', version: 'test', api: 1 },
  });
  const st = await server.configure({ enabled: true, password: 'secret', port: 44660 });
  assert.equal(st.running, true);

  const open = () =>
    new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:44660');
      const msgs = [];
      ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
      ws.onopen = () => resolve({ ws, msgs });
    });
  const wait = (msgs, pred) =>
    new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = () => {
        const m = msgs.find(pred);
        if (m) return resolve(m);
        if (Date.now() - t0 > 3000) return reject(new Error('timed out'));
        setTimeout(tick, 20);
      };
      tick();
    });

  // Wrong password: refused and closed.
  const bad = await open();
  bad.ws.send(JSON.stringify({ op: 'hello', password: 'guess' }));
  const no = await wait(bad.msgs, (m) => m.op === 'hello');
  assert.equal(no.ok, false);

  // Commands before signing in are refused.
  const c = await open();
  c.ws.send(JSON.stringify({ op: 'scene', scene: 'x', id: 1 }));
  assert.match((await wait(c.msgs, (m) => m.re === 1)).error, /hello/);

  c.ws.send(JSON.stringify({ op: 'hello', password: 'secret', client: 'test' }));
  const hi = await wait(c.msgs, (m) => m.op === 'hello');
  assert.equal(hi.ok, true);
  assert.equal(hi.state.scenes[0].name, 'Gameplay');

  c.ws.send(JSON.stringify({ op: 'scene', scene: 'Gameplay', id: 2 }));
  assert.deepEqual((await wait(c.msgs, (m) => m.re === 2)).result, { did: 'scene' });
  c.ws.send(JSON.stringify({ op: 'fail', id: 3 }));
  const f = await wait(c.msgs, (m) => m.re === 3);
  assert.equal(f.ok, false);
  assert.equal(f.error, 'nope');

  // A big message (over 125 and 65535 bytes) round-trips.
  state = { scenes: Array.from({ length: 3000 }, (_, i) => ({ id: `s${i}`, name: `Scene number ${i}` })) };
  server.broadcast(state);
  const pushed = await wait(c.msgs, (m) => m.op === 'state');
  assert.equal(pushed.state.scenes.length, 3000);

  // Changing the password signs everyone out.
  await server.configure({ password: 'other' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(c.ws.readyState, 3);
  await server.stop();

  // Editable recording: which strips get tracks and which sources get files.
  const stems = EditableRecording.stemsFrom(
    { sources: [{ id: 'mic', name: 'Mic', kind: 'input' }, { id: 'cue', name: 'Cue', kind: 'input', monitor: 'only' }] },
    { scenes: [{ id: 's', items: [{ id: 'v', name: 'Clip', audio: {}, source: { type: 'media' } }] }] },
  );
  assert.deepEqual(stems.map((s) => s.name), ['Mic', 'Clip']);
  const cam = { type: 'camera', device: 'c1' };
  const isos = EditableRecording.isosFrom({
    scenes: [
      { id: 'a', items: [{ id: '1', name: 'Cam', iso: true, source: cam }, { id: '2', name: 'Logo', source: { type: 'image' } }] },
      { id: 'b', items: [{ id: '3', name: 'Cam again', iso: true, source: cam }] },
    ],
  });
  assert.deepEqual(isos.map((i) => i.name), ['Cam']);
  assert.equal(isos[0].audio, null, 'no sound chosen: video only');

  // 0.23: a source's own file can carry one strip's sound.
  const withSound = EditableRecording.isosFrom({
    scenes: [{ id: 'a', items: [{ id: '1', name: 'Elgato 4K S', iso: true, isoAudio: { id: 'hdmi', name: 'Elgato 4K S' }, source: { type: 'camera', device: 'e' } }, { id: '2', name: 'Anker', iso: true, isoAudio: { id: 'mic', name: 'Mic/Aux' }, source: cam }] }],
  });
  assert.deepEqual(withSound.map((i) => i.audio), [{ id: 'hdmi', name: 'Elgato 4K S' }, { id: 'mic', name: 'Mic/Aux' }]);
  const started = [];
  const os = require('node:os');
  const fsx = require('node:fs');
  const tmp = fsx.mkdtempSync(require('node:path').join(os.tmpdir(), 'metrr-iso-'));
  const rec = new EditableRecording({
    engine: { startOutput: async (o) => started.push(o), getStatus: () => ({ sources: [] }) },
    folder: tmp,
    file: require('node:path').join(tmp, 'Recording.mkv'),
    settings: { encoder: 'auto', bitrateKbps: 20000 },
    collection: { current: 'a', scenes: [{ id: 'a', items: [{ id: '1', name: 'Elgato 4K S', iso: true, isoAudio: { id: 'hdmi', name: 'Elgato 4K S' }, source: { type: 'camera', device: 'e' } }, { id: '2', name: 'Cam', iso: true, source: cam }] }] },
    audio: { sources: [{ id: 'hdmi', name: 'Elgato 4K S', kind: 'input' }] },
  });
  await rec.start(async () => {});
  const isoOpts = started.filter((o) => String(o.id).startsWith('iso:'));
  assert.equal(isoOpts[0].audioStrip, 'hdmi');
  assert.equal(isoOpts[0].audioStripName, 'Elgato 4K S');
  assert.equal(isoOpts[1].audioStrip, undefined, 'video only');
  fsx.rmSync(tmp, { recursive: true, force: true });

  console.log('remote + editable tests passed');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
