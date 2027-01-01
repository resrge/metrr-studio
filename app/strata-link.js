// Strata Link: graphics sent from Strata (the image editor) through %APPDATA%\resrge-link.
// Strata writes <id>-<rev>.png (or .apng for an animation) plus <id>.json, the manifest naming
// the current file; see Strata's docs/strata-link.md. We watch the folder, list the graphics, and
// copy each revision into Metrr's own folder, so scenes keep working after Strata prunes old
// revisions. Every revision is a new path, so the engine (which keys sources by their settings)
// loads it fresh. Animations play as a looping Media source: FFmpeg decodes APNG with its alpha.
const fs = require('node:fs');
const path = require('node:path');

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE = /^[0-9a-f-]{36}-\d+\.(png|apng)$/i;

let linkDir = '';
let outDir = '';
let watcher = null;
let timer = null;

// The Subathon generator's settings (Strata 0.21+): only known keys, plain values.
function cleanSubathon(o) {
  if (!o || typeof o !== 'object') return null;
  const str = (v, n) => String(v ?? '').slice(0, n);
  return {
    layout: ['list', 'bar', 'timer', 'rules', 'overlay'].includes(o.layout) ? o.layout : 'list',
    theme: str(o.theme, 20), accent: /^#[0-9a-f]{6}$/i.test(o.accent || '') ? o.accent : '',
    title: str(o.title, 60), unit: str(o.unit, 20), current: Math.max(0, Number(o.current) || 0),
    goals: str(o.goals, 4000), timer: str(o.timer, 16), rules: str(o.rules, 2000),
    tickDone: o.tickDone !== false, showCount: o.showCount !== false,
  };
}

function cleanManifest(m) {
  if (!m || typeof m !== 'object' || m.source !== 'strata' || !ID.test(String(m.id)) || !FILE.test(String(m.file))) return null;
  const rev = Math.floor(Number(m.rev));
  if (!(rev >= 1)) return null;
  return {
    id: m.id, rev, file: m.file, name: String(m.name || 'Strata graphic').slice(0, 120),
    target: m.target === 'cutline' ? 'cutline' : 'metrr',
    width: Math.max(1, Number(m.width) || 1), height: Math.max(1, Number(m.height) || 1),
    animated: !!m.animated && /\.apng$/i.test(m.file), frames: Number(m.frames) || 1, durationMs: Number(m.durationMs) || 0,
    strataFile: typeof m.strataFile === 'string' && /\.strata$/i.test(m.strataFile) ? m.strataFile : null,
    linked: m.linked !== false, updated: String(m.updated || ''),
    subathon: cleanSubathon(m.subathon), liveSubathon: !!m.liveSubathon,
  };
}

async function listLinks() {
  if (!linkDir) return [];
  let names = [];
  try { names = await fs.promises.readdir(linkDir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const m = cleanManifest(JSON.parse(await fs.promises.readFile(path.join(linkDir, n), 'utf8')));
      if (m && fs.existsSync(path.join(linkDir, m.file))) out.push({ ...m, path: path.join(linkDir, m.file) });
    } catch { /* being written: the next change event reads it */ }
  }
  return out.sort((a, b) => (a.target === b.target ? a.name.localeCompare(b.name) : a.target === 'metrr' ? -1 : 1));
}

function start({ appData, userData, notify }) {
  linkDir = path.join(appData, 'resrge-link');
  outDir = path.join(userData, 'strata');
  try { fs.mkdirSync(linkDir, { recursive: true }); fs.mkdirSync(outDir, { recursive: true }); } catch { /* nothing to watch */ }
  try {
    watcher = fs.watch(linkDir, () => {
      clearTimeout(timer);
      timer = setTimeout(async () => notify(await listLinks()), 250);
    });
  } catch { watcher = null; }
}

function stop() { watcher?.close(); watcher = null; }

/** Metrr's own copy of the link's current revision: { path, rev, name, animated, width, height }. */
async function prepare(id) {
  if (!ID.test(String(id))) throw new Error('Bad link');
  const m = cleanManifest(JSON.parse(await fs.promises.readFile(path.join(linkDir, `${id}.json`), 'utf8')));
  if (!m) throw new Error('That Strata graphic can’t be read');
  const out = path.join(outDir, m.file);
  if (!fs.existsSync(out)) {
    await fs.promises.copyFile(path.join(linkDir, m.file), `${out}.tmp`);
    await fs.promises.rename(`${out}.tmp`, out);
  }
  // older copies of this graphic aren't needed once the scenes point at the new one
  setTimeout(() => prune(m.id, m.rev).catch(() => {}), 15000);
  return { path: out, rev: m.rev, name: m.name, animated: m.animated, width: m.width, height: m.height };
}

async function prune(id, rev) {
  const re = new RegExp(`^${id}-(\\d+)\\.(png|apng)$`, 'i');
  for (const f of await fs.promises.readdir(outDir)) {
    const x = re.exec(f);
    if (x && Number(x[1]) < rev - 1) await fs.promises.rm(path.join(outDir, f), { force: true });
  }
}

async function strataFileFor(id) {
  if (!ID.test(String(id))) return null;
  try {
    const m = cleanManifest(JSON.parse(await fs.promises.readFile(path.join(linkDir, `${id}.json`), 'utf8')));
    return m?.strataFile && fs.existsSync(m.strataFile) ? m.strataFile : null;
  } catch { return null; }
}

module.exports = {
  cleanSubathon, cleanManifest, listLinks, start, stop, prepare, strataFileFor };
