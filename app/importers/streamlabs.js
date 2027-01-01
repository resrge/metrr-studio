// Streamlabs Desktop scene collections (0.23). Streamlabs Desktop is built on OBS, so its
// sources keep OBS's types and settings; only the file around them differs. A collection is
// turned into OBS's scene-collection shape here and the OBS importer does the rest (relinking
// files, cameras, audio devices, filters, nested scenes, the report).
//
// Where: %APPDATA%\slobs-client\SceneCollections\ (macOS: ~/Library/Application Support/
// slobs-client/SceneCollections/), one <id>.json per collection, names in manifest.json.

const fs = require('node:fs');
const path = require('node:path');

/** Is this parsed JSON a Streamlabs collection (rather than OBS's)? */
function isStreamlabs(data) {
  return Boolean(data && typeof data === 'object' && data.sources?.items && data.scenes?.items);
}

/** Streamlabs widgets are browser sources pointing at streamlabs.com; say which kind. */
function widgetName(src) {
  const url = String(src.settings?.url || '');
  const m = /streamlabs\.com\/(?:widgets\/)?([a-z-]+)/i.exec(url);
  return m ? m[1].replace(/-/g, ' ') : '';
}

/**
 * A Streamlabs collection → OBS's scene-collection JSON. `notes` collects anything worth telling
 * the user (Streamlabs widgets stay browser sources, for instance).
 */
function toObs(slobs, name = 'Streamlabs scenes', notes = []) {
  const sources = [];
  const byId = new Map();
  // Scenes first, so items that show another scene (nested scenes) find it.
  const scenes = (slobs.scenes.items || []).map((sc) => {
    const scene = { name: sc.name, uuid: sc.id, id: 'scene', versioned_id: 'scene', settings: { items: [], custom_size: false }, filters: [] };
    byId.set(sc.id, scene);
    return { sc, scene };
  });
  for (const s of slobs.sources.items || []) {
    if (s.type === 'scene' || byId.has(s.sourceId || s.id)) continue; // the scene itself, above
    const obs = {
      name: s.name,
      uuid: s.sourceId || s.id,
      id: s.type,
      versioned_id: s.type,
      settings: s.settings || {},
      volume: Number.isFinite(s.volume) ? s.volume : 1,
      muted: Boolean(s.muted),
      mixers: Number.isFinite(s.audioMixers) ? s.audioMixers : 255,
      sync: Number.isFinite(s.syncOffset?.sec) ? s.syncOffset.sec * 1e9 + (s.syncOffset.nsec || 0) : 0,
      filters: (s.filters?.items || []).map((f) => ({ id: f.type, versioned_id: f.type, name: f.name, settings: f.settings || {}, enabled: f.visible !== false })),
    };
    if (s.type === 'browser_source' && widgetName(s)) {
      notes.push(`“${s.name}” is a Streamlabs ${widgetName(s)} widget: it comes in as a browser source and keeps working while you're signed in to Streamlabs.`);
    }
    sources.push(obs);
    byId.set(s.sourceId || s.id, obs);
  }
  // Scenes' items (and folders) are nodes; folders are only for the list, so items are flattened.
  let current = '';
  for (const { sc, scene } of scenes) {
    const nodes = sc.sceneItems?.items || sc.nodes?.items || [];
    const items = scene.settings.items;
    for (const n of nodes) {
      if (n.sceneNodeType === 'folder') continue;
      const src = byId.get(n.sourceId);
      if (!src) continue;
      items.push({
        name: src.name,
        source_uuid: src.uuid,
        id: items.length + 1,
        pos: { x: Number(n.x) || 0, y: Number(n.y) || 0 },
        scale: { x: Number.isFinite(n.scaleX) ? n.scaleX : 1, y: Number.isFinite(n.scaleY) ? n.scaleY : 1 },
        rot: Number(n.rotation) || 0,
        align: 5, // top left
        bounds_type: 0,
        bounds: { x: 0, y: 0 },
        crop_left: Number(n.crop?.left) || 0,
        crop_top: Number(n.crop?.top) || 0,
        crop_right: Number(n.crop?.right) || 0,
        crop_bottom: Number(n.crop?.bottom) || 0,
        visible: n.visible !== false,
        locked: Boolean(n.locked),
      });
    }
    // Streamlabs lists a scene's nodes top first (new sources are added at the front, on top);
    // OBS lists items bottom first.
    items.reverse();
    items.forEach((it, i) => (it.id = i + 1));
    sources.push(scene);
    if (sc.id === slobs.scenes.activeId) current = sc.name;
  }
  const t = (slobs.transitions?.transitions || [])[0] || slobs.transitions?.items?.[0];
  const out = { name, sources, current_scene: current || slobs.scenes.items?.[0]?.name || '', current_program_scene: current || '' };
  if (t?.type) {
    out.current_transition = t.name || t.type;
    out.transition_duration = Number(t.duration) || 300;
    out.transitions = [{ name: t.name || t.type, id: t.type, settings: t.settings || {} }];
  }
  return out;
}

/** Streamlabs Desktop's collections on this PC, newest first. */
function findStreamlabsCollections(appData) {
  const dir = path.join(appData || '', 'slobs-client', 'SceneCollections');
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    manifest = null;
  }
  const named = new Map((manifest?.collections || []).filter((c) => !c.deleted).map((c) => [c.id, c.name]));
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json') && n !== 'manifest.json');
  } catch {
    return [];
  }
  return files
    .map((n) => {
      const id = n.replace(/\.json$/i, '');
      if (manifest && !named.has(id)) return null; // deleted in Streamlabs
      const full = path.join(dir, n);
      try {
        const data = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (!isStreamlabs(data)) return null;
        return { path: full, name: named.get(id) || id, scenes: data.scenes.items.length, modified: fs.statSync(full).mtimeMs, app: 'streamlabs' };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.modified - a.modified);
}

module.exports = { isStreamlabs, toObs, findStreamlabsCollections };
