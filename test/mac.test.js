// node test/mac.test.js: the macOS-specific bits that can be checked on any computer (0.21).
const assert = require('node:assert');
const Module = require('node:module');

// --- OBS on macOS: its screen, camera and audio sources come over ---
{
  const { convertObs } = require('../app/importers/obs');
  const item = (name) => ({ name, visible: true, locked: false, pos: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rot: 0, align: 5, bounds_type: 0 });
  const obs = {
    name: 'Mac',
    current_scene: 'Main',
    scene_order: [{ name: 'Main' }],
    DesktopAudioDevice1: { name: 'Desktop Audio', id: 'sck_audio_capture', settings: { type: 0 }, volume: 1, mixers: 1 },
    sources: [
      { name: 'Screen', id: 'screen_capture', settings: { type: 0, display: 1 } },
      { name: 'Old Screen', id: 'display_capture', settings: { display: 0 } },
      { name: 'Facecam', id: 'av_capture_input_v2', settings: { device: '0x1420000046d0825', device_name: 'Logitech Webcam' } },
      { name: 'Elgato', id: 'av_capture_input', settings: { device: 'gone', device_name: 'Game Capture 4K S' } },
      { name: 'App window', id: 'screen_capture', settings: { type: 1, window: 1234 } },
      { name: 'Main', id: 'scene', settings: { items: ['Screen', 'Old Screen', 'Facecam', 'Elgato', 'App window'].map(item) } },
    ],
    groups: [],
  };
  const { collection, report } = convertObs(obs, {
    canvas: { w: 1920, h: 1080 },
    displays: [{ index: 1, width: 2880, height: 1800 }, { index: 2, width: 1920, height: 1080 }],
    cameras: [{ id: '0x1420000046d0825', name: 'Logitech Webcam' }, { id: 'abc', name: 'Game Capture 4K S' }],
  });
  const items = collection.scenes[0].items.map((i) => i.source);
  assert.deepStrictEqual(items.map((s) => s.type), ['display', 'display', 'camera', 'camera', 'display'], 'Mac OBS sources become displays and cameras');
  assert.strictEqual(items[0].displayIndex, 2, 'screen_capture keeps its display');
  assert.strictEqual(items[1].displayIndex, 1, 'display_capture keeps its display');
  assert.strictEqual(items[2].device, '0x1420000046d0825', 'camera matched by AVFoundation id');
  assert.strictEqual(items[3].device, 'abc', 'camera matched by name when the id changed');
  assert.ok(report.notes.some((n) => n.includes('App window')), 'a window capture is flagged');
  assert.ok(collection.audio.some((a) => a.kind === 'output'), 'Mac desktop audio becomes a desktop audio strip');
  console.log('mac obs import tests passed');
}

// --- Twitch hears the real macOS version, not the Darwin kernel's ---
{
  const os = require('node:os');
  const EB = require('../app/enhanced-broadcasting');
  const had = process.getSystemVersion;
  process.getSystemVersion = () => '15.7.7';
  const mac = EB.systemOf(os.release(), 'darwin', 'x64');
  assert.strictEqual(mac.name, 'macOS');
  assert.strictEqual(mac.version, '15.7.7', 'Electron\'s macOS version');
  assert.strictEqual(EB.systemOf('24.6.0', 'darwin', 'x64').version, '24.6.0', 'an explicit release is left alone');
  process.getSystemVersion = had;
  console.log('mac enhanced broadcasting tests passed');
}

// --- Updates on a Mac: the zip for this Mac's processor, GitHub's checksum, the Mac mirror ---
{
  const realLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === 'electron') return { app: { getPath: () => require('node:os').tmpdir(), isPackaged: false }, net: {} };
    return realLoad.call(this, request, ...rest);
  };
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const realArch = Object.getOwnPropertyDescriptor(process, 'arch');
  const release = {
    tag_name: 'v0.21.0',
    body: 'notes',
    assets: [
      { name: 'MetrrStudio-Setup-0.21.0-build20261207.exe', browser_download_url: 'win', digest: 'sha256:aaa' },
      { name: 'latest.json', browser_download_url: 'json' },
      { name: 'MetrrStudio-0.21.0-build20261207-mac-x64.dmg', browser_download_url: 'dmg-x64', digest: 'sha256:ddd' },
      { name: 'MetrrStudio-0.21.0-build20261207-mac-x64.zip', browser_download_url: 'zip-x64', digest: 'sha256:bbb' },
      { name: 'MetrrStudio-0.21.0-build20261207-mac-arm64.zip', browser_download_url: 'zip-arm64', digest: 'sha256:ccc' },
    ],
  };
  const load = (platform, arch) => {
    Object.defineProperty(process, 'platform', { value: platform });
    Object.defineProperty(process, 'arch', { value: arch });
    delete require.cache[require.resolve('../app/updater')];
    return require('../app/updater');
  };
  const run = async () => {
    for (const [arch, url, sha] of [['x64', 'zip-x64', 'bbb'], ['arm64', 'zip-arm64', 'ccc']]) {
      const { Updater, appBundleOf } = load('darwin', arch);
      const u = new Updater({ owner: 'resrge', repo: 'metrr-studio', mirror: 'https://metrrstudio.com/updates/latest.json', version: '0.20.1', build: '' });
      u.getJSON = async () => release;
      const info = await u.fromGitHub();
      assert.strictEqual(info.url, url, `${arch}: its own zip`);
      assert.strictEqual(info.sha256, sha, `${arch}: GitHub's checksum`);
      assert.strictEqual(info.build, '20261207');
      assert.strictEqual(u.mirrorUrl(), `https://metrrstudio.com/updates/latest-mac-${arch}.json`, `${arch}: the Mac mirror file`);
      assert.strictEqual(appBundleOf('/Applications/Metrr Studio.app/Contents/MacOS/Metrr Studio'), '/Applications/Metrr Studio.app');
      assert.strictEqual(appBundleOf('/Users/me/metrr/node_modules/electron/dist/electron'), null, 'not an app: no bundle');
      u.getJSON = async () => ({ ...release, assets: release.assets.filter((a) => !a.name.includes('mac')) });
      await assert.rejects(u.fromGitHub(), /Mac/, 'a Windows-only release says the Mac download is missing');
    }
    const { Updater } = load('win32', 'x64');
    const w = new Updater({ owner: 'resrge', repo: 'metrr-studio', mirror: 'https://metrrstudio.com/updates/latest.json', version: '0.20.1', build: '' });
    w.getJSON = async (url) => (url === 'json' ? { build: '20261207', sha256: 'aaa' } : release);
    assert.strictEqual((await w.fromGitHub()).url, 'win', 'Windows still takes the installer');
    assert.strictEqual(w.mirrorUrl(), 'https://metrrstudio.com/updates/latest.json');
  };
  run()
    .then(() => console.log('mac updater tests passed'))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => {
      Object.defineProperty(process, 'platform', realPlatform);
      Object.defineProperty(process, 'arch', realArch);
      Module._load = realLoad;
    });
}
