// Streamlabs Desktop collections (0.23): turned into OBS's shape, then the OBS importer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isStreamlabs, toObs, findStreamlabsCollections } = require('../app/importers/streamlabs');
const { convertObs } = require('../app/importers/obs');

const slobs = {
  sources: {
    items: [
      { sourceId: 'cam1', name: 'Cam', type: 'dshow_input', settings: { video_device_id: 'Elgato Facecam:\\\\?\\usb#vid' }, volume: 1, muted: false, filters: { items: [{ name: 'Green screen', type: 'chroma_key_filter_v2', settings: { similarity: 300 }, visible: true }] } },
      { sourceId: 'img1', name: 'Frame', type: 'image_source', settings: { file: 'C:\\Packs\\frame.png' } },
      { sourceId: 'alerts', name: 'Alert Box', type: 'browser_source', settings: { url: 'https://streamlabs.com/alert-box/v3/abc', width: 800, height: 600 } },
      { sourceId: 'mic', name: 'Mic/Aux', type: 'wasapi_input_capture', settings: { device_id: 'default' }, volume: 0.5, muted: true },
      { sourceId: 'scene_overlays', name: 'Overlays', type: 'scene', settings: {} },
    ],
  },
  scenes: {
    activeId: 'scene_game',
    items: [
      { id: 'scene_overlays', name: 'Overlays', sceneItems: { items: [{ sceneItemId: 'a', sourceId: 'alerts', x: 560, y: 0, scaleX: 1, scaleY: 1, visible: true }] } },
      {
        id: 'scene_game',
        name: 'Gaming',
        sceneItems: {
          items: [
            { sceneItemId: 'f', sceneNodeType: 'folder', name: 'Stuff' },
            { sceneItemId: 'o', sourceId: 'scene_overlays', x: 0, y: 0, scaleX: 1, scaleY: 1, visible: true },
            { sceneItemId: 'c', sourceId: 'cam1', x: 1280, y: 720, scaleX: 0.333, scaleY: 0.333, crop: { left: 10, top: 0, right: 0, bottom: 0 }, visible: true, locked: true },
            { sceneItemId: 'fr', sourceId: 'img1', x: 0, y: 0, scaleX: 1, scaleY: 1, visible: false },
            { sceneItemId: 'm', sourceId: 'mic', visible: true },
          ],
        },
      },
    ],
  },
  transitions: { transitions: [{ name: 'Fade', type: 'fade_transition', duration: 400 }] },
};

assert.ok(isStreamlabs(slobs));
assert.ok(!isStreamlabs({ sources: [], current_scene: 'x' }), 'OBS collections are not');
const notes = [];
const obs = toObs(slobs, 'My Streamlabs', notes);
assert.equal(obs.current_scene, 'Gaming');
const gaming = obs.sources.find((s) => s.id === 'scene' && s.name === 'Gaming');
assert.deepEqual(gaming.settings.items.map((i) => i.name), ['Mic/Aux', 'Frame', 'Cam', 'Overlays'], 'bottom first, folders gone');
const camItem = gaming.settings.items.find((i) => i.name === 'Cam');
assert.deepEqual([camItem.pos.x, camItem.scale.x, camItem.crop_left, camItem.locked], [1280, 0.333, 10, true]);
assert.equal(obs.sources.filter((s) => s.name === 'Overlays').length, 1, 'a scene once, even though Streamlabs lists it as a source too');
assert.ok(notes.some((n) => n.includes('Alert Box') && n.includes('alert box widget')));
assert.equal(obs.transitions[0].id, 'fade_transition');

// Through the OBS importer: scenes, nested scene as a bundle, chroma key as an effect, audio strip.
const { collection, report } = convertObs(obs, {
  baseDir: os.tmpdir(),
  canvas: { w: 1920, h: 1080 },
  displays: [],
  cameras: [{ id: 'cam-1', name: 'Elgato Facecam' }],
  endpointNames: new Map(),
  imageSize: () => ({ w: 1920, h: 1080 }),
  nestedAsBundles: true,
});
const scene = collection.scenes.find((s) => s.name === 'Gaming');
assert.ok(scene, 'Gaming imported');
const cam = scene.items.find((i) => i.name === 'Cam');
assert.equal(cam.source.device, 'cam-1');
assert.equal(cam.effects[0].kind, 'chromakey');
assert.equal(cam.effects[0].p[0], 0.3);
assert.ok(collection.bundles.some((b) => b.name === 'Overlays'), 'nested scene became a bundle');
const mic = collection.audio.find((a) => a.name === 'Mic/Aux');
assert.ok(mic && mic.muted, 'mic strip, muted');
assert.ok(report.scenes >= 1);

// Finding them: manifest names, deleted ones left out.
const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'slobs-'));
const dir = path.join(appData, 'slobs-client', 'SceneCollections');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'abc.json'), JSON.stringify(slobs));
fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify(slobs));
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ collections: [{ id: 'abc', name: 'Main' }, { id: 'old', name: 'Old', deleted: true }] }));
const found = findStreamlabsCollections(appData);
assert.deepEqual(found.map((c) => [c.name, c.scenes, c.app]), [['Main', 2, 'streamlabs']]);
fs.rmSync(appData, { recursive: true, force: true });
console.log('streamlabs import tests passed');
