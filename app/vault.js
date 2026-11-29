// Asset vault: keeps a private copy of every file your scenes use, puts back files that go
// missing, keeps rolling snapshots of your scenes, and packs scenes + files into one
// .metrrpack file to move to another PC or share a layout.
//
// Layout (inside %APPDATA%\Metrr Studio\vault):
//   files/<sha256>/<original name>   one copy per distinct file content
//   index.json                       original path -> { hash, name, size, mtime }
//   snapshots/scenes-<time>.json     rolling copies of scenes.json

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const SNAPSHOT_EVERY_MS = 10 * 60 * 1000; // at most one routine snapshot per 10 minutes
const KEEP_SNAPSHOTS = 40;
const MAX_VAULT_FILE = 4 * 1024 * 1024 * 1024; // skip single files over 4 GB

/** Every file reference in a collection, with a setter to point it elsewhere. */
function fileRefs(collection) {
  const refs = [];
  const items = [...(collection.scenes || []).flatMap((s) => s.items || []), ...(collection.bundles || []).flatMap((b) => b.items || [])];
  for (const item of items) {
    const src = item.source || {};
    if (src.type === 'image') {
      if (src.path) refs.push({ path: src.path, set: (p) => (src.path = p) });
      (src.paths || []).forEach((p, i) => p && refs.push({ path: p, set: (np) => (src.paths[i] = np) }));
    } else if (src.type === 'media') {
      (src.paths || []).forEach((p, i) => p && refs.push({ path: p, set: (np) => (src.paths[i] = np) }));
    }
    // Text files and local web pages are live content that other apps rewrite (and a page pulls
    // in files of its own), so they're not snapshotted here.
  }
  const t = collection.transition;
  if (t && t.stingerPath) refs.push({ path: t.stingerPath, set: (p) => (t.stingerPath = p) });
  return refs;
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

const exists = (p) => fsp.access(p).then(() => true, () => false);
const safeName = (name) => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120) || 'file';

class Vault {
  constructor(root) {
    this.root = root;
    this.filesDir = path.join(root, 'files');
    this.snapDir = path.join(root, 'snapshots');
    this.indexFile = path.join(root, 'index.json');
    this.index = {};
    try {
      this.index = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')).byPath || {};
    } catch {
      this.index = {};
    }
    this.busy = Promise.resolve();
    this.lastSnapshot = 0;
  }

  saveIndex() {
    fs.mkdirSync(this.root, { recursive: true });
    const tmp = `${this.indexFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ byPath: this.index }, null, 1));
    fs.renameSync(tmp, this.indexFile);
  }

  vaultPath(entry) {
    return path.join(this.filesDir, entry.hash, entry.name);
  }

  /** Copy any new or changed files the collection uses into the vault (one at a time, queued). */
  backup(collection) {
    const paths = [...new Set(fileRefs(collection).map((r) => r.path))];
    this.busy = this.busy.then(async () => {
      let changed = false;
      for (const p of paths) {
        if (p.startsWith(this.filesDir)) continue; // already pointing into the vault
        let st;
        try {
          st = await fsp.stat(p);
        } catch {
          continue; // missing: restore handles it
        }
        if (!st.isFile() || st.size > MAX_VAULT_FILE) continue;
        const known = this.index[p];
        if (known && known.size === st.size && known.mtime === st.mtimeMs && (await exists(this.vaultPath(known)))) continue;
        try {
          const hash = await hashFile(p);
          const entry = { hash, name: safeName(path.basename(p)), size: st.size, mtime: st.mtimeMs };
          const dest = this.vaultPath(entry);
          if (!(await exists(dest))) {
            await fsp.mkdir(path.dirname(dest), { recursive: true });
            await fsp.copyFile(p, `${dest}.part`);
            await fsp.rename(`${dest}.part`, dest);
          }
          this.index[p] = entry;
          changed = true;
        } catch {
          /* unreadable right now (locked, permissions): try again next save */
        }
      }
      if (changed) this.saveIndex();
    });
    return this.busy;
  }

  /**
   * Put back files the collection uses that have gone missing. Each goes back to where it was;
   * if that folder can't be written, the collection is pointed at the vault copy instead.
   * Returns { restored: [path], relinked: [path], missing: [path] } (and edits `collection`
   * in place for relinked files).
   */
  async restoreMissing(collection) {
    const report = { restored: [], relinked: [], missing: [] };
    for (const ref of fileRefs(collection)) {
      if (await exists(ref.path)) continue;
      const entry = this.index[ref.path];
      const copy = entry && this.vaultPath(entry);
      if (!copy || !(await exists(copy))) {
        if (!report.missing.includes(ref.path)) report.missing.push(ref.path);
        continue;
      }
      if (report.restored.includes(ref.path)) continue;
      try {
        await fsp.mkdir(path.dirname(ref.path), { recursive: true });
        await fsp.copyFile(copy, ref.path);
        const st = await fsp.stat(ref.path);
        this.index[ref.path] = { ...entry, mtime: st.mtimeMs };
        report.restored.push(ref.path);
      } catch {
        ref.set(copy);
        report.relinked.push(ref.path);
      }
    }
    if (report.restored.length) this.saveIndex();
    return report;
  }

  // --- Snapshots ---------------------------------------------------------------

  /** Keep a copy of the scenes (at most every 10 minutes unless `force`). */
  snapshot(collection, { force = false, label = '' } = {}) {
    const now = Date.now();
    if (!force && now - this.lastSnapshot < SNAPSHOT_EVERY_MS) return null;
    this.lastSnapshot = now;
    fs.mkdirSync(this.snapDir, { recursive: true });
    const name = `scenes-${new Date(now).toISOString().replace(/[:.]/g, '-')}${label ? `-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}` : ''}.json`;
    fs.writeFileSync(path.join(this.snapDir, name), JSON.stringify(collection));
    this.prune();
    return name;
  }

  prune() {
    const all = this.listSnapshots();
    for (const s of all.slice(KEEP_SNAPSHOTS)) fs.rmSync(path.join(this.snapDir, s.name), { force: true });
  }

  /** Newest first. */
  listSnapshots() {
    let names = [];
    try {
      names = fs.readdirSync(this.snapDir).filter((n) => /^scenes-.*\.json$/.test(n));
    } catch {
      return [];
    }
    return names
      .map((name) => {
        const st = fs.statSync(path.join(this.snapDir, name));
        let scenes = 0;
        try {
          scenes = (JSON.parse(fs.readFileSync(path.join(this.snapDir, name), 'utf8')).scenes || []).length;
        } catch {
          /* unreadable snapshot */
        }
        const label = ((name.match(/^scenes-[0-9T-]+?-\d{3}Z-(.+)\.json$/) || [])[1] || '').replace(/-/g, ' ');
        return { name, time: st.mtimeMs, scenes, label };
      })
      .sort((a, b) => b.time - a.time);
  }

  readSnapshot(name) {
    if (!/^scenes-[\w.-]+\.json$/.test(name)) throw new Error('Not a snapshot');
    return JSON.parse(fs.readFileSync(path.join(this.snapDir, name), 'utf8'));
  }

  // --- Packs (.metrrpack = gzipped tar: manifest.json + files/) ------------------

  /** Pack the given scenes (and the bundles and files they use) into `dest`. */
  async exportPack(collection, sceneIds, dest, tmpRoot) {
    const scenes = collection.scenes.filter((s) => !sceneIds || sceneIds.includes(s.id));
    const usedBundles = new Set(scenes.flatMap((s) => s.items).filter((i) => i.source.type === 'bundle').map((i) => i.source.bundleId));
    const pack = JSON.parse(JSON.stringify({
      format: 'metrr-pack',
      version: 1,
      scenes,
      bundles: (collection.bundles || []).filter((b) => usedBundles.has(b.id)),
      transition: collection.transition,
    }));
    const stage = path.join(tmpRoot, `pack-${Date.now()}`);
    await fsp.mkdir(path.join(stage, 'files'), { recursive: true });
    const done = new Map();
    const skipped = [];
    for (const ref of fileRefs(pack)) {
      if (done.has(ref.path)) {
        ref.set(done.get(ref.path));
        continue;
      }
      if (!(await exists(ref.path))) {
        skipped.push(ref.path);
        continue;
      }
      const rel = `files/${done.size}_${safeName(path.basename(ref.path))}`;
      await fsp.copyFile(ref.path, path.join(stage, rel));
      done.set(ref.path, rel);
      ref.set(rel);
    }
    await fsp.writeFile(path.join(stage, 'manifest.json'), JSON.stringify(pack, null, 1));
    await run('tar', ['-czf', dest, '-C', stage, '.']);
    await fsp.rm(stage, { recursive: true, force: true });
    return { files: done.size, skipped };
  }

  /** Unpack a .metrrpack into `intoDir` and return its scenes/bundles with paths pointing there. */
  async importPack(file, intoDir) {
    await fsp.mkdir(intoDir, { recursive: true });
    await run('tar', ['-xzf', file, '-C', intoDir]);
    const pack = JSON.parse(await fsp.readFile(path.join(intoDir, 'manifest.json'), 'utf8'));
    if (pack.format !== 'metrr-pack') throw new Error('That file isn’t a Metrr pack.');
    for (const ref of fileRefs(pack)) {
      // Only paths inside the pack's own files/ folder are accepted.
      if (!/^files\/[^/\\]+$/.test(ref.path)) {
        ref.set('');
        continue;
      }
      ref.set(path.join(intoDir, ref.path));
    }
    return pack;
  }
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true }, (err, _out, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve()));
  });
}

module.exports = { Vault, fileRefs };
