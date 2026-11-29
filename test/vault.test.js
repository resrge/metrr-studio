// node test/vault.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Vault, fileRefs } = require('../app/vault');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'metrr-vault-'));
  const assets = path.join(tmp, 'Overlays');
  fs.mkdirSync(assets);
  const logo = path.join(assets, 'logo.png');
  const clip = path.join(assets, 'intro.mp4');
  const sting = path.join(assets, 'stinger.webm');
  fs.writeFileSync(logo, 'PNGDATA');
  fs.writeFileSync(clip, 'MP4DATA');
  fs.writeFileSync(sting, 'WEBMDATA');
  const collection = {
    scenes: [{ id: 'a', name: 'Starting', items: [
      { id: 'i1', source: { type: 'image', path: logo, paths: [] } },
      { id: 'b', source: { type: 'bundle', bundleId: 'B1' } },
    ] }, { id: 'z', name: 'Other', items: [] }],
    bundles: [{ id: 'B1', name: 'Overlays', items: [{ id: 'm1', source: { type: 'media', paths: [clip] } }] }],
    transition: { kind: 'stinger', stingerPath: sting },
  };
  assert.strictEqual(fileRefs(collection).length, 3, 'finds image, bundle media and stinger');

  const vault = new Vault(path.join(tmp, 'vault'));
  await vault.backup(collection);
  assert.ok(fs.existsSync(vault.vaultPath(vault.index[logo])), 'logo copied into the vault');

  // Someone deletes the overlay folder.
  fs.rmSync(assets, { recursive: true });
  const report = await vault.restoreMissing(collection);
  assert.deepStrictEqual(report.restored.sort(), [clip, logo, sting].sort());
  assert.strictEqual(fs.readFileSync(logo, 'utf8'), 'PNGDATA', 'restored to its original place');

  // Snapshots
  vault.snapshot(collection, { force: true, label: 'before import' });
  const snaps = vault.listSnapshots();
  assert.strictEqual(snaps.length, 1);
  assert.strictEqual(snaps[0].scenes, 2);
  assert.strictEqual(snaps[0].label, 'before import');
  assert.strictEqual(vault.readSnapshot(snaps[0].name).scenes[0].name, 'Starting');
  assert.throws(() => vault.readSnapshot('../index.json'));

  // Pack round trip (only the "Starting" scene and the bundle it uses)
  const pack = path.join(tmp, 'layout.metrrpack');
  const out = await vault.exportPack(collection, ['a'], pack, tmp);
  assert.strictEqual(out.files, 3);
  const imported = await vault.importPack(pack, path.join(tmp, 'imported'));
  assert.strictEqual(imported.scenes.length, 1);
  assert.strictEqual(imported.bundles.length, 1);
  assert.strictEqual(fs.readFileSync(imported.bundles[0].items[0].source.paths[0], 'utf8'), 'MP4DATA');
  assert.ok(imported.transition.stingerPath.startsWith(path.join(tmp, 'imported')));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('vault tests passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
