// Strata Link: reading Strata's manifests and keeping Metrr's own copy of each revision.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const link = require('../app/strata-link');

const ID = '2fa14e95-fdd8-47ff-a2be-0772e4f32a27';
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('  ok', name); };

(async () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'metrr-'));
  const dir = path.join(appData, 'resrge-link');
  const events = [];
  link.start({ appData, userData, notify: (l) => events.push(l) });
  const write = (rev, animated, extra = {}) => {
    const file = `${ID}-${rev}.${animated ? 'apng' : 'png'}`;
    fs.writeFileSync(path.join(dir, file), Buffer.from(`picture ${rev}`));
    fs.writeFileSync(path.join(dir, `${ID}.json`), JSON.stringify({ version: 1, id: ID, name: 'BRB', source: 'strata', target: 'metrr', file, rev, width: 1920, height: 1080, animated, ...extra }));
  };

  await test('only well-formed Strata manifests are used', () => {
    assert.equal(link.cleanManifest({ source: 'strata', id: ID, file: `${ID}-2.png`, rev: 2 }).target, 'metrr');
    assert.equal(link.cleanManifest({ source: 'strata', id: ID, file: '..\\..\\x.png', rev: 2 }), null);
    assert.equal(link.cleanManifest({ source: 'strata', id: ID, file: `${ID}-2.png`, rev: 0 }), null);
    assert.equal(link.cleanManifest({ source: 'strata', id: ID, file: `${ID}-2.png`, rev: 2, animated: true }).animated, false); // a .png is never animated
  });

  await test('each revision becomes its own copy in Metrr’s folder', async () => {
    write(1, false);
    const list = await link.listLinks();
    assert.equal(list.length, 1);
    const a = await link.prepare(ID);
    assert.ok(a.path.startsWith(userData) && fs.readFileSync(a.path, 'utf8') === 'picture 1' && !a.animated);
    write(2, true);
    const b = await link.prepare(ID);
    assert.ok(b.path.endsWith('-2.apng') && b.animated && b.rev === 2 && b.path !== a.path);
    await assert.rejects(link.prepare('nope'));
  });

  await test('changes are reported, and Edit in Strata only opens real .strata files', async () => {
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(events.length >= 1 && events.at(-1)[0].rev === 2);
    assert.equal(await link.strataFileFor(ID), null);
    const doc = path.join(appData, 'BRB.strata');
    fs.writeFileSync(doc, 'x');
    write(3, false, { strataFile: doc });
    assert.equal(await link.strataFileFor(ID), doc);
  });

  link.stop();
  await test('Live Subathon: generator settings are read safely and the widget draws them', async () => {
    const clean = link.cleanSubathon({ layout: 'bar', theme: 'neon', accent: 'javascript:x', goals: '50 Face reveal\n100 Tattoo', current: '37', junk: 1, title: 'x'.repeat(500) });
    assert.equal(clean.layout, 'bar'); assert.equal(clean.accent, ''); assert.equal(clean.current, 37); assert.equal(clean.title.length, 60);
    assert.equal(clean.junk, undefined);
    assert.equal(link.cleanSubathon(null), null);
    const m = link.cleanManifest({ source: 'strata', id: ID, rev: 3, file: `${ID}-3.png`, subathon: { layout: 'overlay' }, liveSubathon: true });
    assert.equal(m.subathon.layout, 'overlay'); assert.equal(m.liveSubathon, true);
    global.window = {};
    require('../app/widgets/strata-subathon.js');
    const S = global.window.StrataSubathon;
    const spec = S.subathonTemplate({ ...clean, current: 60, timer: '12:34:56' });
    assert.equal(spec.w, 1280);
    assert.ok(spec.layers.find((l) => l.name === 'Count').content.startsWith('60 / 100'));
    // render onto a fake canvas: every drawing call must exist
    const calls = [];
    const ctx = new Proxy({}, { get: (_t, k) => (k === 'canvas' ? {} : (...a) => calls.push(k)), set: () => true });
    S.render(spec, { width: 0, height: 0, getContext: () => ctx });
    assert.ok(calls.includes('fillText') && calls.includes('fill'));
  });
  console.log(`strata: ${passed} passed`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
