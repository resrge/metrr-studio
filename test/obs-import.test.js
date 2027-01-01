// node test/obs-import.test.js
const assert = require('node:assert');
const { convertObs, placeItem, composePlacement, readPlacement, obsColor, parseWindowSpec } = require('../app/importers/obs');

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.01, `${msg}: ${a} vs ${b}`);
const P = (o) => ({ pos: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rot: 0, align: 5, boundsType: 0, boundsAlign: 0, bounds: null, crop: { l: 0, t: 0, r: 0, b: 0 }, ...o });

// --- placement maths ---
let t = placeItem(P({ pos: { x: 100, y: 50 }, scale: { x: 0.5, y: 0.5 } }), { w: 400, h: 200 });
near(t.x, 100, 'top-left x'); near(t.y, 50, 'top-left y'); near(t.scaleX, 0.5, 'scale');
t = placeItem(P({ pos: { x: 960, y: 540 }, align: 0 }), { w: 200, h: 100 });
near(t.x, 860, 'centred x'); near(t.y, 490, 'centred y');
t = placeItem(P({ pos: { x: 1920, y: 1080 }, align: 2 | 8 }), { w: 200, h: 100 });
near(t.x, 1720, 'bottom-right x'); near(t.y, 980, 'bottom-right y');
t = placeItem(P({ boundsType: 2, boundsAlign: 0, bounds: { x: 1920, y: 1080 } }), { w: 1280, h: 720 });
near(t.scaleX, 1.5, 'bounds fit scale'); near(t.x, 0, 'bounds x'); near(t.y, 0, 'bounds y');
t = placeItem(P({ boundsType: 2, boundsAlign: 0, bounds: { x: 1920, y: 1080 } }), { w: 1080, h: 1080 });
near(t.scaleX, 1, 'square in 16:9 bounds'); near(t.x, 420, 'pillarboxed x');
t = placeItem(P({ pos: { x: 500, y: 500 }, rot: 90 }), { w: 200, h: 100 });
near(t.x, 350, 'rotated x'); near(t.y, 550, 'rotated y'); near(t.rotation, 90, 'rotation');
t = placeItem(P({ crop: { l: 100, t: 0, r: 100, b: 0 } }), { w: 400, h: 200 });
near(t.cropLeft, 100, 'crop kept');
// group at (100,100) scale 2 → child at (10,10) lands at (120,120), twice the size
const child = composePlacement(P({ pos: { x: 10, y: 10 } }), P({ pos: { x: 100, y: 100 }, scale: { x: 2, y: 2 } }), { w: 500, h: 500 });
near(child.pos.x, 120, 'grouped x'); near(child.pos.y, 120, 'grouped y'); near(child.scale.x, 2, 'grouped scale');
assert.strictEqual(obsColor(4278190335), '#ff0000ff', 'ABGR red');
assert.deepStrictEqual(parseWindowSpec('Minecraft#3A Java:GLFW30:javaw.exe'), { title: 'Minecraft: Java', process: 'javaw.exe' });

// --- a whole collection, shaped like a typical streamer's setup ---
const item = (name, extra = {}) => ({ name, visible: true, locked: false, pos: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rot: 0, align: 5, bounds_type: 0, ...extra });
const obs = {
  name: 'Anime Stream',
  current_scene: 'Starting',
  current_transition: 'Stinger',
  transition_duration: 300,
  transitions: [{ name: 'Stinger', id: 'obs_stinger_transition', settings: { path: 'C:/Users/Creator/Desktop/Pack/stinger.webm', transition_point: 750 } }],
  scene_order: [{ name: 'Audio' }, { name: 'Overlays' }, { name: 'Starting' }, { name: 'Gaming Scene' }],
  DesktopAudioDevice1: { name: 'Desktop Audio', id: 'wasapi_output_capture', settings: { device_id: 'default' }, volume: 1, mixers: 1 },
  AuxAudioDevice1: { name: 'Mic', id: 'wasapi_input_capture', settings: { device_id: '{0.0.1.00000000}.{abc}' }, volume: 0.5, mixers: 3,
    filters: [{ id: 'noise_suppress_filter_v2', name: 'Noise', settings: {} }, { id: 'noise_gate_filter', name: 'Gate', settings: { open_threshold: -30 } }, { id: 'vst_filter', name: 'VST' }] },
  sources: [
    { name: 'Spotify', id: 'wasapi_process_output_capture', settings: { window: 'Spotify Premium:Chrome_WidgetWin_0:Spotify.exe' }, volume: 0.25, mixers: 1 },
    { name: 'Game Audio', id: 'wasapi_output_capture', settings: { device_id: '{0.0.0.00000000}.{game}' }, mixers: 3 },
    { name: 'Audio', id: 'scene', settings: { items: [item('Spotify'), item('Game Audio')] } },
    { name: 'Frame', id: 'image_source', settings: { file: 'C:/Users/Creator/Desktop/Pack/assets/frame.png' } },
    { name: 'Alerts', id: 'browser_source', settings: { url: 'https://streamlabs.com/alert-box/v3/abc', width: 1920, height: 1080, css: 'body{}' } },
    { name: 'Overlays', id: 'scene', settings: { items: [item('Alerts'), item('Frame', { pos: { x: 1920, y: 1080 }, align: 10 })] } },
    { name: 'Anime Stream Overlays', id: 'browser_source', settings: { is_local_file: true, local_file: 'C:/Users/Creator/Desktop/Pack/assets/starting.html', width: 1920, height: 1080 } },
    { name: 'Starting .webm', id: 'ffmpeg_source', settings: { local_file: 'C:/Users/Creator/Desktop/Pack/assets/Starting.webm', looping: true }, volume: 1, mixers: 1 },
    { name: 'Starting', id: 'scene', settings: { items: [item('Overlays'), item('Audio'), item('Anime Stream Overlays'), item('Starting .webm', { visible: false })] } },
    { name: 'Game', id: 'game_capture', settings: { capture_mode: 'any_fullscreen' } },
    { name: 'Cam', id: 'dshow_input', settings: { video_device_id: 'Elgato Facecam:\\\\?\\usb#vid' }, filters: [{ id: 'chroma_key_filter_v2', name: 'Chroma Key' }] },
    { name: 'Name', id: 'text_gdiplus_v3', settings: { text: 'JEREMY', font: { face: 'Arial', size: 72, flags: 1 }, color: 16777215, outline: true, outline_size: 4 } },
    { name: 'Facecam Group', id: 'group', settings: { cx: 640, cy: 360, items: [item('Cam', { bounds_type: 2, bounds: { x: 640, y: 360 } }), item('Name', { pos: { x: 20, y: 300 } })] } },
    { name: 'Gaming Scene', id: 'scene', settings: { items: [item('Game', { bounds_type: 2, bounds: { x: 1920, y: 1080 } }), item('Overlays'), item('Facecam Group', { pos: { x: 1260, y: 700 }, scale: { x: 1, y: 1 } }), item('Mystery', {})] } },
    { name: 'Mystery', id: 'ndi_source', settings: {} },
  ],
  groups: [],
};
// the group lives in "groups" in real files
obs.groups.push(obs.sources.find((s) => s.name === 'Facecam Group'));
obs.sources = obs.sources.filter((s) => s.name !== 'Facecam Group');

// A pack folder of our own: the OBS paths point at C:/Users/Creator/..., which doesn't exist,
// so the importer has to find these files here instead.
const os = require('os');
const fsT = require('fs');
const pathT = require('path');
const PACK = fsT.mkdtempSync(pathT.join(os.tmpdir(), 'metrr-obs-pack-'));
fsT.mkdirSync(pathT.join(PACK, 'assets'), { recursive: true });
for (const f of ['stinger.webm', 'assets/frame.png', 'assets/Starting.webm']) fsT.writeFileSync(pathT.join(PACK, f), '');
process.on('exit', () => fsT.rmSync(PACK, { recursive: true, force: true }));

const { collection, report } = convertObs(obs, {
  baseDir: PACK,
  canvas: { w: 1920, h: 1080 },
  displays: [{ index: 1, width: 2560, height: 1440 }],
  cameras: [{ id: 'cam-1', name: 'Elgato Facecam' }],
  endpointNames: new Map([['{0.0.1.00000000}.{abc}', 'Chat Mic (RØDECaster Pro II)']]),
  imageSize: () => ({ w: 400, h: 200 }),
});

const names = collection.scenes.map((s) => s.name);
assert.deepStrictEqual(names, ['Starting', 'Gaming Scene'], '"Audio" became strips and "Overlays" a bundle, not scenes');
assert.deepStrictEqual(collection.bundles.map((b) => b.name), ['Overlays', 'Facecam Group'], 'the nested Overlays scene and the group each became a bundle');
const starting = collection.scenes[0];
assert.deepStrictEqual(starting.items.map((i) => i.source.type), ['bundle', 'browser', 'media'], 'Overlays bundle, page, video (Audio scene dropped)');
assert.strictEqual(starting.items[2].visible, false, 'hidden stays hidden');
const gaming = collection.scenes[1];
assert.strictEqual(gaming.items.find((i) => i.source.type === 'bundle').source.bundleId, starting.items[0].source.bundleId, 'same Overlays bundle shared by both scenes');
const facecam = collection.bundles.find((b) => b.name === 'Facecam Group');
assert.deepStrictEqual(facecam.items.map((i) => i.name), ['Cam', 'Name'], 'group contents kept');

// strips: desktop, mic (device name resolved, filters mapped), Spotify app audio, game audio
const strips = Object.fromEntries(collection.audio.map((a) => [a.name, a]));
assert.strictEqual(strips.Mic.device, 'Chat Mic (RØDECaster Pro II)');
near(strips.Mic.volumeDb, -6, 'mic volume 0.5 → -6 dB');
assert.strictEqual(strips.Mic.tracks, 3);
assert.strictEqual(strips.Mic.filters.suppress, true);
assert.strictEqual(strips.Mic.filters.gate.thresholdDb, -30);
assert.strictEqual(strips.Spotify.kind, 'app');
assert.strictEqual(strips.Spotify.device, 'Spotify.exe');
assert.ok(strips['Game Audio'], 'audio from the nested Audio scene became a strip');

// placement: frame anchored bottom-right in the bundle
const frame = collection.bundles[0].items.find((i) => i.name === 'Frame');
near(frame.transform.x, 1520, 'frame x'); near(frame.transform.y, 880, 'frame y');
// files from the creator's PC found in the pack folder
assert.ok(frame.source.path.startsWith(PACK + pathT.sep), 'relinked image');
assert.ok(collection.transition.stingerPath.startsWith(PACK + pathT.sep), 'relinked stinger');
assert.strictEqual(collection.transition.kind, 'stinger');
assert.strictEqual(collection.transition.stingerPointMs, 750);
// group children flattened into canvas space
const cam = gaming.items.flat().find((i) => i.name === 'Cam') || collection.bundles.flatMap((b) => b.items).find((i) => i.name === 'Cam');
assert.ok(cam, 'camera imported');
assert.strictEqual(cam.source.device, 'cam-1', 'camera matched by name');
assert.ok(cam.pendingObs, 'camera placed when its size is known');
near(placeItem(cam.pendingObs, { w: 1920, h: 1080 }).x, 1260, 'camera fits the group box: x');
near(placeItem(cam.pendingObs, { w: 1920, h: 1080 }).scaleX, 1 / 3, 'camera fits the group box: scale');
const text = [...gaming.items, ...collection.bundles.flatMap((b) => b.items)].find((i) => i.name === 'Name');
assert.strictEqual(text.source.color, '#ffffffff'); assert.strictEqual(text.source.bold, true); assert.strictEqual(text.source.outline, 4);
// report
assert.ok(report.unsupported.some((u) => u.what === 'Mystery'), 'NDI reported');
assert.ok(!report.unsupported.some((u) => u.what.startsWith('Chroma Key')), 'chroma key comes over (0.23)');
assert.deepStrictEqual(cam.effects, [{ kind: 'chromakey', enabled: true, p: [0.4, 0.08, 0.1], c: ['#00ff00'] }], 'as a Chroma key effect');
assert.ok(report.unsupported.some((u) => u.what.startsWith('VST')), 'VST reported');
assert.ok(report.missing.some((m) => m.path.endsWith('starting.html')), 'missing local page reported');
assert.ok(report.relinked.length >= 3, 'relinked files listed');
console.log('obs import tests passed', JSON.stringify({ scenes: report.scenes, bundles: report.bundles, sources: report.sources, audio: report.audio, relinked: report.relinked.length, missing: report.missing.length, unsupported: report.unsupported.length }));

// --- A 2560×1440 OBS collection into a 1920×1080 canvas, one nested scene placed two ways ---
{
  const sceneItem = (name, extra = {}) => ({ name, visible: true, pos: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rot: 0, align: 5, bounds_type: 0, ...extra });
  const big = {
    name: 'Big',
    resolution: { x: 2560, y: 1440 },
    current_scene: 'A',
    scene_order: [{ name: 'A' }, { name: 'B' }],
    sources: [
      { name: 'Overlays', uuid: 'ov', id: 'scene', settings: { items: [sceneItem('Panel', { pos: { x: 880, y: 400 } })] } },
      { name: 'Panel', uuid: 'p', id: 'color_source', settings: { color: 0xff0000ff, width: 100, height: 100 } },
      { name: 'A', uuid: 'a', id: 'scene', settings: { items: [sceneItem('Overlays')] } },
      { name: 'B', uuid: 'b', id: 'scene', settings: { items: [sceneItem('Overlays', { pos: { x: 40, y: 0 } })] } },
    ],
  };
  const { collection: c2, report: r2 } = convertObs(big, { baseDir: PACK, canvas: { w: 1920, h: 1080 }, displays: [], cameras: [], endpointNames: new Map(), imageSize: () => null });
  assert.equal(c2.bundles.length, 1, 'one bundle even though B moves it');
  const panel = c2.bundles[0].items[0];
  assert.equal(Math.round(panel.transform.x), 660, 'scaled from 2560 to 1920');
  assert.equal(Math.round(panel.transform.scaleX * 100), 75);
  const holderB = c2.scenes.find((s) => s.name === 'B').items[0];
  assert.equal(Math.round(holderB.overrides[panel.id].transform.x), 690, "B's own placement: (880 + 40) × 0.75");
  assert.ok(!c2.scenes.find((s) => s.name === 'A').items[0].overrides, 'A uses the shared placement');
  assert.ok(r2.notes[0].includes('2560×1440'), 'canvas note');
  console.log('obs canvas + shared bundle tests passed');
}
