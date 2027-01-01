// Metrr Studio UI: scenes, sources, properties, preview editing, audio mixer + tracks,
// recording and streaming.
//
// The UI owns the scene collection (names, order, transforms, audio) and saves it to disk.
// On every change the whole collection is sent to the engine, which keeps captures running
// across scenes, draws the live scene on the GPU and mixes the audio sources.

const $ = (id) => document.getElementById(id);

const els = {
  banner: $('banner'),
  engineTag: $('engineTag'),
  recPill: $('recPill'),
  recTime: $('recTime'),
  livePill: $('livePill'),
  liveLabel: $('liveLabel'),
  liveTime: $('liveTime'),
  liveStats: $('liveStats'),
  streamBtn: $('streamBtn'),
  bitrateRow: $('bitrateRow'),
  brInput: $('brInput'),
  stage: $('stage'),
  canvas: $('preview'),
  programCanvas: $('programCanvas'),
  programStage: $('programStage'),
  overlay: $('overlay'),
  stageEmpty: $('stageEmpty'),
  sceneList: $('sceneList'),
  sceneAdd: $('sceneAdd'),
  sceneDelete: $('sceneDelete'),
  sourceList: $('sourceList'),
  sourceAdd: $('sourceAdd'),
  sourceMenu: $('sourceMenu'),
  sourceUp: $('sourceUp'),
  sourceDown: $('sourceDown'),
  sourceDelete: $('sourceDelete'),
  propsEmpty: $('propsEmpty'),
  propsBody: $('propsBody'),
  pError: $('pError'),
  recordBtn: $('recordBtn'),
  shotBtn: $('shotBtn'),
  settingsBtn: $('settingsBtn'),
  lastFile: $('lastFile'),
  lastFileLabel: $('lastFileLabel'),
  lastFileLink: $('lastFileLink'),
  statGpu: $('statGpu'),
  statCanvas: $('statCanvas'),
  statRender: $('statRender'),
  statusMsg: $('statusMsg'),
  settingsModal: $('settingsModal'),
};

const ctx = els.canvas.getContext('2d', { alpha: false });
const programCtx = els.programCanvas.getContext('2d', { alpha: false });

// --- Studio Mode -------------------------------------------------------------
// The scene list selects what you edit (currentSceneId). In Studio Mode that's the Preview pane,
// and programSceneId is what's live; Transition copies one to the other.
const studioOn = () => Boolean(state.collection?.studioMode);
const programScene = () =>
  (studioOn() && state.collection.scenes.find((s) => s.id === state.collection.programSceneId)) || currentScene();

const state = {
  ready: false, // engine running
  settings: null,
  displays: [],
  cameras: [],
  audioDevices: { inputs: [], outputs: [] },
  collection: null,
  selectedId: null,
  sizes: new Map(), // item id -> { w, h } natural source size reported by the engine
  expanded: new Set(), // bundle items open in the Sources list
  errors: new Map(), // item id -> error string
  recording: false,
  streaming: false,
  streamBusy: false,
  encoders: [],
  busy: false,
  lastFile: null,
  pendingFrame: null,
  drag: null,
  lastShownError: null,
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const baseName = (p) => (p || '').split(/[\\/]/).pop();
const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
/** Paths are shown right-aligned (so the file name stays visible); LRM marks keep them reading left to right. */
const ltr = (p) => `\u200E${p}\u200E`;
const canvasW = () => state.settings.canvasWidth;
const canvasH = () => state.settings.canvasHeight;

const ENCODER_NAMES = { nvenc: 'NVIDIA', amf: 'AMD', qsv: 'Intel Quick Sync', vt: 'Apple VideoToolbox', x264: 'CPU (x264)' };
/**
 * After a recording starts: a warning when one encoder makes six or more videos at once (an
 * Enhanced Broadcasting stream counts every track), since it falls behind and every output,
 * the stream too, drops frames. Suggests the idle encoder this PC has, if any.
 */
function encoderOverload(r) {
  const busy = r?.busiest;
  if (!busy || busy.count < 6 || busy.id === 'x264') return '';
  const name = busy.name || ENCODER_NAMES[busy.id] || 'the GPU';
  const fix = r.spare
    ? `Set Settings → Output → Recording encoder to ${r.spareName || ENCODER_NAMES[r.spare]}: it's idle, and the recording looks the same.`
    : 'Turn off the vertical recording, Dual Format or “Record on its own” on sources you won’t edit, or lower Enhanced Broadcasting’s Max tracks.';
  return `Heads up: the ${name} encoder is making ${busy.count} videos at once (the stream’s tracks, the recording and each source on its own). That’s more than one encoder keeps up with, so the stream and recording can drop frames. ${fix}`;
}

function cleanError(err) {
  const msg = err && err.message ? err.message : String(err);
  return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

let msgTimer = null;
function showMessage(text, kind = '') {
  els.statusMsg.textContent = text;
  els.statusMsg.className = `status-msg ${kind}`;
  clearTimeout(msgTimer);
  if (kind !== 'error') msgTimer = setTimeout(() => (els.statusMsg.textContent = ''), 6000);
}

function formatDuration(seconds) {
  const s = Math.floor(seconds);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

const ICONS = {
  headphones: '<svg viewBox="0 0 16 16"><path d="M2.5 10V8a5.5 5.5 0 0 1 11 0v2"/><rect x="2" y="9.5" width="3" height="4.5" rx="1"/><rect x="11" y="9.5" width="3" height="4.5" rx="1"/></svg>',
  display: '<svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="8" rx="1"/><path d="M6 14h4M8 11v3"/></svg>',
  image: '<svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1"/><path d="M2.5 11l3.5-3.5 3 3 2-2 2.5 2.5"/><circle cx="10.5" cy="6" r="1"/></svg>',
  color: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></svg>',
  camera: '<svg viewBox="0 0 16 16"><rect x="1.5" y="4" width="9.5" height="8" rx="1.2"/><path d="M11 7l3.5-2v6L11 9"/></svg>',
  window: '<svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1"/><path d="M2 5.5h12"/></svg>',
  game: '<svg viewBox="0 0 16 16"><path d="M4.5 5h7a3 3 0 012.9 3.8l-.6 2.2a1.6 1.6 0 01-2.7.7L9.6 10H6.4l-1.5 1.7a1.6 1.6 0 01-2.7-.7l-.6-2.2A3 3 0 014.5 5z"/><path d="M5 7v2M4 8h2"/></svg>',
  media: '<svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1"/><path d="M6.5 6v4l3.5-2z"/></svg>',
  slideshow: '<svg viewBox="0 0 16 16"><rect x="3.5" y="2" width="11" height="8.5" rx="1"/><path d="M1.5 4.5v8a1 1 0 001 1H12"/></svg>',
  text: '<svg viewBox="0 0 16 16"><path d="M3 4V3h10v1M8 3v10M6 13h4"/></svg>',
  bundle: '<svg viewBox="0 0 16 16"><path d="M2.5 5.5 8 2.5l5.5 3-5.5 3z"/><path d="M2.5 8.5 8 11.5l5.5-3M2.5 11 8 14l5.5-3"/></svg>',
  scene: '<svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1"/><rect x="5" y="6" width="6" height="4"/></svg>',
  widget: '<svg viewBox="0 0 16 16"><circle cx="8" cy="9" r="5.5"/><path d="M8 6v3l2 1.5M6.5 1.5h3M8 1.5v2"/></svg>',
  browser: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c2 2 2.6 4 2.6 6S10 12 8 14M8 2C6 4 5.4 6 5.4 8S6 12 8 14"/></svg>',
  gradient: '<svg viewBox="0 0 16 16"><defs><linearGradient id="ig" x1="0" x2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".15"/><stop offset="1" stop-color="currentColor"/></linearGradient></defs><rect x="2" y="3" width="12" height="10" rx="1" fill="url(#ig)"/></svg>',
  noise: '<svg viewBox="0 0 16 16"><path d="M1.5 9c1.5-3 3-3 4.5 0s3 3 4.5 0 3-3 4 0"/><path d="M1.5 5c1.5-2 3-2 4.5 0M10.5 12c1.5 2 3 2 4 0"/></svg>',
  fx: '<svg viewBox="0 0 16 16"><path d="M3 2.5v11M8 2.5v11M13 2.5v11"/><circle cx="3" cy="10" r="1.6"/><circle cx="8" cy="5.5" r="1.6"/><circle cx="13" cy="9" r="1.6"/></svg>',
  mute: '<svg viewBox="0 0 16 16"><path d="M2.5 6h2.5l3.5-3v10L5 10H2.5z"/><path d="M11 6l4 4M15 6l-4 4"/></svg>',
  speaker: '<svg viewBox="0 0 16 16"><path d="M2.5 6h2.5l3.5-3v10L5 10H2.5z"/><path d="M11 5.5a3.5 3.5 0 010 5M12.8 3.8a6 6 0 010 8.4"/></svg>',
  close: '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  eye: '<svg viewBox="0 0 16 16"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>',
  eyeOff: '<svg viewBox="0 0 16 16"><path d="M2 2l12 12M6.6 4c.4-.1.9-.2 1.4-.2 4.1 0 6.5 4.5 6.5 4.5s-.6 1.1-1.7 2.3M4.2 5.4C2.5 6.6 1.5 8.3 1.5 8.3S3.9 12.5 8 12.5c1 0 1.9-.2 2.7-.6"/></svg>',
  lock: '<svg viewBox="0 0 16 16"><rect x="3.5" y="7" width="9" height="6.5" rx="1"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2"/></svg>',
  unlock: '<svg viewBox="0 0 16 16"><rect x="3.5" y="7" width="9" height="6.5" rx="1"/><path d="M5.5 7V5a2.5 2.5 0 014.9-.6"/></svg>',
};

// ---------------------------------------------------------------------------
// Scene model
// ---------------------------------------------------------------------------

const defaultTransform = () => ({
  x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, cropLeft: 0, cropTop: 0, cropRight: 0, cropBottom: 0,
});

function newScene(name, items = []) {
  return { id: uid(), name, items };
}

function displayItem(displayIndex) {
  return {
    id: uid(),
    name: 'Display Capture',
    source: { type: 'display', displayIndex },
    transform: defaultTransform(),
    visible: true,
    locked: false,
    pendingFit: 'fit',
  };
}

function cameraItem(device) {
  return {
    id: uid(),
    name: 'Camera',
    source: { type: 'camera', device, width: 1920, height: 1080, fps: 30, deactivateWhenHidden: true },
    transform: defaultTransform(),
    visible: true,
    locked: false,
    pendingFit: 'fit',
  };
}

function makeItem(name, source, extra = {}) {
  return { id: uid(), name, source, transform: defaultTransform(), visible: true, locked: false, ...extra };
}

/** What kind of source this is in the UI (a slideshow is an image source with several files). */
const itemKind = (item) => (item.source.type === 'image' && item.kind === 'slideshow' ? 'slideshow' : item.source.type);

/** Per-item audio (media sources). */
const itemAudio = (item) => (item.audio ||= { volumeDb: 0, muted: false, tracks: 1 });

const defaultTransition = () => ({ kind: 'fade', direction: 'left', durationMs: 300, stingerPath: '', stingerPointMs: 500, audioFadeMs: 1000 });

/** Desktop audio + default mic, like most streaming apps start with. */
function defaultAudio() {
  return [
    { id: uid(), name: 'Desktop Audio', kind: 'output', device: '', volumeDb: 0, muted: false, tracks: 1 },
    { id: uid(), name: 'Mic/Aux', kind: 'input', device: '', volumeDb: 0, muted: false, tracks: 1 },
  ];
}

function defaultCollection() {
  const items = state.displays.length ? [displayItem(state.displays[0].index)] : [];
  const scene = newScene('Scene 1', items);
  return { version: 3, currentSceneId: scene.id, scenes: [scene], audio: defaultAudio(), transition: defaultTransition() };
}

const currentScene = () =>
  state.collection.scenes.find((s) => s.id === state.collection.currentSceneId) || state.collection.scenes[0];

// --- Bundles: shared, full-canvas groups of sources used by many scenes ------------
// A bundle's sources keep ordinary canvas positions, so editing one inside any scene edits it
// everywhere, and a scene never has to be left (or go black) to fix an overlay live.
const bundles = () => (state.collection.bundles ||= []);
const bundleById = (id) => bundles().find((b) => b.id === id) || null;
const bundleOf = (item) => (item?.source.type === 'bundle' ? bundleById(item.source.bundleId) : null);
/** Bundles placed in the scene being edited. */
const sceneBundles = () => currentScene().items.map(bundleOf).filter(Boolean);
// A source inside a bundle can be placed differently in each scene: the scene's bundle item keeps
// `overrides[childId] = { transform, visible }`. While editing, bundle sources are handed out as
// *views* that read and write the current scene's placement (or the shared one), so every editing
// path (canvas, properties, menus, keys) works the same either way.
const RAW = Symbol('raw');
const raw = (item) => (item && item[RAW]) || item;
const views = new Map(); // `${holderId}|${childId}` -> view

/** Placement of `child` in the scene that holds `holder`: its override, or null (shared). */
const overrideOf = (holder, child) => holder.overrides?.[child.id] || null;
const perScene = (holder) => bundleOf(holder)?.layout === 'perScene';

function ensureOverride(holder, child) {
  holder.overrides ||= {};
  return (holder.overrides[child.id] ||= { transform: { ...child.transform }, visible: child.visible });
}

function viewOf(holder, child) {
  const key = `${holder.id}|${child.id}`;
  let view = views.get(key);
  if (!view) {
    view = new Proxy(child, {
      get(target, prop) {
        if (prop === RAW) return target;
        if (prop === 'holder') return holder;
        if (prop === 'transform' || prop === 'visible') {
          const ov = perScene(holder) ? ensureOverride(holder, target) : overrideOf(holder, target);
          if (ov) return prop === 'visible' ? ov.visible ?? target.visible : ov.transform;
        }
        return Reflect.get(target, prop);
      },
      set(target, prop, value) {
        if (prop === 'transform' || prop === 'visible') {
          const ov = perScene(holder) ? ensureOverride(holder, target) : overrideOf(holder, target);
          if (ov) {
            ov[prop] = value;
            return true;
          }
        }
        return Reflect.set(target, prop, value);
      },
    });
    views.set(key, view);
  }
  return view;
}

/** Every source you can select while editing this scene: its own, plus those inside its bundles. */
const editableItems = () => [
  ...currentScene().items,
  ...currentScene().items.filter((i) => bundleOf(i)).flatMap((holder) => bundleOf(holder).items.map((c) => viewOf(holder, c))),
];
const selectedItem = () => editableItems().find((i) => i.id === state.selectedId) || null;
/** The list an item lives in (the scene's, or a bundle's). */
const containerOf = (item) => {
  item = raw(item);
  if (currentScene().items.includes(item)) return currentScene().items;
  return bundles().find((b) => b.items.includes(item))?.items || currentScene().items;
};
/** Position of an item (or a view of one) in a list. */
const indexIn = (list, item) => list.indexOf(raw(item));
const allItems = () => [...state.collection.scenes.flatMap((sc) => sc.items), ...bundles().flatMap((b) => b.items)];
const scenesUsingBundle = (id) => state.collection.scenes.filter((sc) => sc.items.some((i) => i.source.type === 'bundle' && i.source.bundleId === id));

/**
 * What the engine draws for a scene: bundles and nested scenes expanded in place (back to front),
 * each child with an id unique to where it's shown (`parent~child`).
 */
function flattenItems(items, prefix = '', depth = 0, seen = new Set()) {
  const out = [];
  for (const item of items) {
    const id = prefix + item.id;
    if (item.source.type === 'bundle' || item.source.type === 'scene') {
      if (!item.visible || depth > 4) continue;
      let children = [];
      if (item.source.type === 'bundle') {
        // This scene's own placement of each bundle source, where it has one.
        children = (bundleOf(item)?.items || []).map((c) => {
          const ov = overrideOf(item, c);
          return ov ? { ...c, transform: ov.transform, visible: ov.visible ?? c.visible } : c;
        });
      }
      else if (!seen.has(item.source.sceneId)) {
        children = state.collection.scenes.find((sc) => sc.id === item.source.sceneId)?.items || [];
      }
      const nextSeen = item.source.type === 'scene' ? new Set([...seen, item.source.sceneId]) : seen;
      out.push(...flattenItems(children, `${id}~`, depth + 1, nextSeen));
      continue;
    }
    out.push({ ...item, id });
  }
  return out;
}

/** Natural size of an item's source, or null until the engine reports it. */
function sourceSize(item) {
  if (item.source.type === 'color') return { w: item.source.width, h: item.source.height };
  if (isGenerator(item)) return generatorSize(item);
  const s = state.sizes.get(item.id);
  return s && s.w > 0 && s.h > 0 ? s : null;
}

/** Engine status ids are flattened (`parent~child`); sizes belong to the child item itself. */
function statusKey(id) {
  const i = id.lastIndexOf('~');
  return i >= 0 ? id.slice(i + 1) : id;
}

function croppedSize(item) {
  const size = sourceSize(item);
  if (!size) return null;
  const t = item.transform;
  return { w: Math.max(1, size.w - t.cropLeft - t.cropRight), h: Math.max(1, size.h - t.cropTop - t.cropBottom) };
}

/** Item box in canvas pixels (unrotated), or null if the size isn't known yet. */
function itemBox(item) {
  const c = croppedSize(item);
  if (!c) return null;
  const t = item.transform;
  return { x: t.x, y: t.y, w: c.w * t.scaleX, h: c.h * t.scaleY, rot: t.rotation || 0 };
}

function fitItem(item, mode) {
  const c = croppedSize(item);
  if (!c) return false;
  const t = item.transform;
  if (mode === 'fill') {
    t.scaleX = canvasW() / c.w;
    t.scaleY = canvasH() / c.h;
    t.x = 0;
    t.y = 0;
    return true;
  }
  let s = Math.min(canvasW() / c.w, canvasH() / c.h);
  if (mode === 'center') s = 1;
  if (mode === 'auto') s = Math.min(1, s); // images: native size unless bigger than the canvas
  t.scaleX = s;
  t.scaleY = s;
  t.x = (canvasW() - c.w * s) / 2;
  t.y = (canvasH() - c.h * s) / 2;
  return true;
}

// ---------------------------------------------------------------------------
// Sync: push to engine (every change) and save to disk (debounced)
// ---------------------------------------------------------------------------

let pushQueued = false;
function pushScene({ cut = false } = {}) {
  if (cut) state.forceCut = true;
  if (pushQueued) return;
  pushQueued = true;
  requestAnimationFrame(() => {
    pushQueued = false;
    if (!state.ready) return;
    // The engine answered before extras.js loaded (it describes sources): try again in a moment.
    if (typeof engineSourceOf !== 'function') {
      setTimeout(pushScene, 50);
      return;
    }
    // Every scene goes to the engine so captures keep running across scene switches.
    const cutNow = state.forceCut;
    state.forceCut = false;
    const once = cutNow ? '' : state.forceTransition;
    state.forceTransition = null;
    const usual = state.collection.transition || defaultTransition();
    const base0 = cutNow ? { ...usual, kind: 'cut' } : once ? { ...usual, kind: once } : usual;
    const base = { ...base0, kind: engineTransitionKind(base0.kind) };
    const scenes = state.collection.scenes.map((scene) => ({
      id: scene.id,
      items: flattenItems(scene.items, '', 0, new Set([scene.id]))
        .filter((i) => !state.reloadPaths || !JSON.stringify(i.source).split('"').some((v) => state.reloadPaths.has(v)))
        // Paused after a crash: not sent to the engine until you turn it back on.
        .filter((i) => !isPausedSource(i))
        // Gradient / Noise sources whose feature is switched off aren't drawn.
        .filter((i) => typeof engineSkips !== 'function' || !engineSkips(i)) // extras.js may still be loading
        .map((i) => {
        const out = { id: i.id, name: i.name, source: engineSourceOf(i), transform: i.transform, visible: i.visible, ...engineExtras(i, i.id) };
        if (i.cornerRadius > 0) out.cornerRadius = Math.min(2000, Number(i.cornerRadius));
        if (recordsOwn(i)) {
          out.iso = true;
          // The sound for its own file, worked out here where camera links and names are known.
          const snd = isoAudioOf(i);
          if (snd) out.isoAudio = snd;
        }
        if (i.audio) out.audio = { volume: dbToGain(i.audio.volumeDb), muted: i.audio.muted, tracks: i.audio.tracks, monitor: i.audio.monitor || 'off' };
        return out;
      }),
      // A per-scene override only changes the type; timing and the stinger video come from the default.
      transition: scene.transition && !cutNow && !once ? { ...base, kind: engineTransitionKind(scene.transition) } : null,
    }));
    const json = JSON.stringify({
      current: programScene().id,
      studio: studioOn() ? currentScene().id : '',
      scenes,
      transition: base,
      keepCameras: keepCamerasForEngine(),
      vertical: { enabled: verticalOn(), width: vSize().w, height: vSize().h },
      multiview: typeof window.multiviewForEngine === 'function' ? window.multiviewForEngine() : { enabled: false }, // multiview.js may still be loading
    });
    window.studio.setCollection(json).catch((e) => showMessage(cleanError(e), 'error'));
    sendRemoteState();
    followSceneMix();
    syncHotkeys();
    syncChat();
    if (typeof window.syncMultiview === 'function') window.syncMultiview();
  });
}

// Sources Metrr was starting when it closed unexpectedly last time (see main.js): kept off
// for this session until you turn them back on.
const isPausedKey = (key) => Boolean(state.pausedKeys?.has(key));
const isPausedSource = (item) => ['display', 'window', 'game', 'camera'].includes(item.source.type) && isPausedKey(JSON.stringify(item.source));
function resumePaused(key) {
  state.pausedKeys?.delete(key);
  changed();
  pushAudio();
  renderMixer();
}

const dbToGain = (db) => (db <= -60 ? 0 : Math.pow(10, db / 20));

function pushAudio() {
  if (!state.ready) return;
  // App Audio paused after a crash isn't sent to the engine until the user resumes it.
  const live = state.collection.audio.filter((a) => !state.pausedAudio?.has(a.id) && !isPausedKey(`audio:${a.kind}:${a.device || ''}`));
  const sources = live.map((a) => ({
    id: a.id,
    name: a.name,
    kind: a.kind,
    device: a.device,
    volume: dbToGain(levelOf(a).volumeDb),
    muted: Boolean(levelOf(a).muted),
    fadeMs: audioGlideMs,
    tracks: typeof a.tracks === 'number' ? a.tracks : 1,
    filters: a.filters || {},
    monitor: a.monitor || 'off',
    duck: a.duck?.enabled ? a.duck : { enabled: false },
    syncOffsetMs: clamp(Number(a.syncOffsetMs) || 0, 0, 2000),
  }));
  window.studio.setAudio(JSON.stringify({ sources, monitorDevice: state.collection.monitorDevice || '' })).catch((e) => showMessage(cleanError(e), 'error'));
}

let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => window.studio.saveCollection(state.collection), 400);
}

/** Call after any model change. */
function changed({ lists = true, props = true } = {}) {
  if (typeof historyNote === 'function') historyNote();
  sendRemoteState();
  pushScene();
  saveSoon();
  if (lists) renderLists();
  if (props) renderProps();
  renderOverlay();
  if (typeof renderVerticalPane === 'function') renderVerticalPane();
  renderTransition();
  renderStudio();
  if (mediaStripKey() !== state.mediaStripKey) renderMixer();
}

function renderStudio() {
  const on = studioOn();
  $('studioBtn').classList.toggle('on', on);
  $('studioBtn').textContent = on ? 'Exit Studio' : 'Studio';
  $('editLabel').hidden = !on;
  $('studioMid').hidden = !on;
  $('programPane').hidden = !on;
  $('editSceneName').textContent = currentScene().name;
  $('programSceneName').textContent = programScene().name;
  const same = currentScene().id === programScene().id;
  $('transitionBtn').disabled = same;
  $('cutBtn').disabled = same;
  const kind = currentScene().transition || transition().kind;
  $('transitionKindLabel').textContent = same ? 'Already live' : kind === 'stinger' ? 'Stinger' : `${kind[0].toUpperCase()}${kind.slice(1)}`;
  els.programStage.style.aspectRatio = `${canvasW()} / ${canvasH()}`;
  els.programStage.style.setProperty('--ar', String(canvasW() / canvasH()));
}

function setStudio(on) {
  if (on === studioOn()) return;
  state.collection.studioMode = on;
  // Program keeps showing what's live; on the way out, the editor follows Program so nothing
  // changes on stream.
  if (on) state.collection.programSceneId = currentScene().id;
  else state.collection.currentSceneId = programScene().id;
  state.pendingFrame = null;
  state.pendingProgram = null;
  changed();
  requestAnimationFrame(() => renderOverlay());
}

function sendToProgram(cut) {
  if (!studioOn() || currentScene().id === programScene().id) return;
  state.collection.programSceneId = currentScene().id;
  pushScene({ cut });
  saveSoon();
  renderLists();
  renderStudio();
  if (mediaStripKey() !== state.mediaStripKey) renderMixer();
}

$('studioBtn').addEventListener('click', () => setStudio(!studioOn()));
$('transitionBtn').addEventListener('click', () => sendToProgram(false));
$('cutBtn').addEventListener('click', () => sendToProgram(true));

/** Scene items whose source carries its own audio (video/audio files) get a mixer strip. */
const mediaItems = () => {
  if (!state.collection) return [];
  const scenes = [...new Set([programScene(), currentScene()])];
  // Flattened, so media inside bundles gets a strip too (ids match what the engine meters).
  const seen = new Set();
  return scenes
    .flatMap((sc) => flattenItems(sc.items, '', 0, new Set([sc.id])))
    .filter((i) => i.source.type === 'media' && !seen.has(i.id) && seen.add(i.id));
};
const mediaStripKey = () =>
  `${state.collection ? `${programScene().id}/${currentScene().id}` : ''}|${mediaItems().map((i) => `${i.id}:${i.name}:${i.visible}`).join(',')}`;

// ---------------------------------------------------------------------------
// Preview frames
// ---------------------------------------------------------------------------

// Program frames go to the main canvas, or to the Program pane in Studio Mode; the edit scene's
// frames (Studio Mode only) go to the main canvas.
window.studio.onPreviewFrame((frame) => {
  // The vertical canvas's frames are painted by its own pane (extras.js), never here.
  if (frame.vertical || frame.multiview) return; // multiview.js paints the scene grid
  if (frame.studio) {
    if (studioOn()) state.pendingFrame = frame;
  } else if (studioOn()) {
    state.pendingProgram = frame;
  } else {
    state.pendingFrame = frame;
  }
});

function paint(canvas, context, frame) {
  if (canvas.width !== frame.width || canvas.height !== frame.height) {
    canvas.width = frame.width;
    canvas.height = frame.height;
  }
  const pixels = new Uint8ClampedArray(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
  context.putImageData(new ImageData(pixels, frame.width, frame.height), 0, 0);
}

function drawLoop() {
  if (state.pendingFrame) {
    paint(els.canvas, ctx, state.pendingFrame);
    state.pendingFrame = null;
  }
  if (state.pendingProgram) {
    paint(els.programCanvas, programCtx, state.pendingProgram);
    state.pendingProgram = null;
  }
  requestAnimationFrame(drawLoop);
}
requestAnimationFrame(drawLoop);

// ---------------------------------------------------------------------------
// Lists (scenes + sources)
// ---------------------------------------------------------------------------

function startRename(li, current, onDone) {
  const nameEl = li.querySelector('.name');
  const input = document.createElement('input');
  input.className = 'rename';
  input.value = current;
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    onDone(save && v ? v : null);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
    e.stopPropagation();
  });
  input.addEventListener('blur', () => finish(true));
}

function renderLists() {
  renderKeptCameras();
  // Scenes
  els.sceneList.innerHTML = '';
  for (const scene of state.collection.scenes) {
    const li = document.createElement('li');
    const onProgram = studioOn() && scene.id === programScene().id;
    li.className = `list-item${scene.id === currentScene().id ? ' active' : ''}${onProgram ? ' on-program' : ''}`;
    li.dataset.id = scene.id;
    li.classList.toggle('has-mix', hasSceneAudio(scene));
    li.innerHTML = '<span class="name"></span>';
    li.querySelector('.name').textContent = scene.name;
    if (onProgram) li.insertAdjacentHTML('beforeend', '<span class="program-tag" title="Live in Program">PROGRAM</span>');
    li.addEventListener('click', () => switchScene(scene.id));
    li.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showContextMenu(e.clientX, e.clientY, sceneMenuEntries(scene));
    });
    wireSceneRowDnd(li, scene);
    li.addEventListener('dblclick', () =>
      startRename(li, scene.name, (name) => {
        if (name) scene.name = name;
        changed();
      }),
    );
    els.sceneList.appendChild(li);
  }
  els.sceneDelete.disabled = state.collection.scenes.length <= 1;

  // Sources (top of the list = drawn on top = last in the array)
  els.sourceList.innerHTML = '';
  const items = currentScene().items;
  const addRow = (item, { child = false, bundleItem = null } = {}) => {
    const li = document.createElement('li');
    const bundle = bundleOf(item);
    li.className = `list-item${item.id === state.selectedId ? ' active' : ''}${item.visible ? '' : ' hidden-src'}${child ? ' bundle-child' : ''}`;
    const pausedSrc = isPausedSource(item);
    const err = pausedSrc ? 'Paused: Metrr closed while starting this last time. Right-click → Turn back on.' : state.errors.get(item.id);
    li.innerHTML = `
      ${bundle ? `<button class="chevron${state.expanded.has(item.id) ? ' open' : ''}" data-act="expand" title="Show what's in this bundle"><svg viewBox="0 0 10 10"><path d="M3 1.5 6.5 5 3 8.5"/></svg></button>` : ''}
      <span class="src-kind">${ICONS[itemKind(item)] || ''}</span>
      <span class="name"></span>
      ${child && overrideOf(bundleItem, raw(item)) ? '<span class="here-tag" title="Placed separately in this scene">this scene</span>' : ''}
      ${typeof window.showOn === 'function' && window.showOn(raw(item)) !== 'both' ? `<span class="canvas-tag" title="${window.showOn(raw(item)) === 'vertical' ? 'Only on the vertical canvas' : 'Only on the main canvas'}">${window.showOn(raw(item)) === 'vertical' ? 'V only' : 'Main only'}</span>` : ''}
      ${bundle && scenesUsingBundle(bundle.id).length > 1 ? `<span class="shared-tag" title="Used by ${scenesUsingBundle(bundle.id).length} scenes; edits here change them all">shared ×${scenesUsingBundle(bundle.id).length}</span>` : ''}
      ${err ? '<span class="warn-dot"></span>' : ''}
      <button class="item-btn${item.locked ? ' on' : ''}" data-act="lock" title="${item.locked ? 'Unlock' : 'Lock'}">${item.locked ? ICONS.lock : ICONS.unlock}</button>
      <button class="item-btn on" data-act="eye" title="${item.visible ? 'Hide' : 'Show'}${child ? (overrideOf(bundleItem, raw(item)) ? ' (in this scene only)' : ' (in every scene using this bundle)') : ''}">${item.visible ? ICONS.eye : ICONS.eyeOff}</button>`;
    li.querySelector('.name').textContent = bundle ? bundle.name : item.name;
    li.dataset.id = item.id;
    if (err) li.title = err;
    li.addEventListener('contextmenu', (e) => {
      e.stopPropagation();
      openSourceMenu(e, item);
    });
    wireSourceRowDnd(li, item);
    li.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'eye') item.visible = !item.visible;
      else if (act === 'lock') item.locked = !item.locked;
      else if (act === 'expand') {
        if (state.expanded.has(item.id)) state.expanded.delete(item.id);
        else state.expanded.add(item.id);
      } else state.selectedId = item.id;
      changed();
    });
    li.addEventListener('dblclick', (e) => {
      if (e.target.closest('[data-act]')) return;
      if (bundle) {
        state.expanded.has(item.id) ? state.expanded.delete(item.id) : state.expanded.add(item.id);
        changed({ props: false });
        return;
      }
      startRename(li, item.name, (name) => {
        if (name) item.name = name;
        changed();
      });
    });
    els.sourceList.appendChild(li);
    if (bundle && state.expanded.has(item.id)) {
      if (!bundle.items.length) {
        const empty = document.createElement('li');
        empty.className = 'bundle-empty';
        empty.textContent = 'Empty: select the bundle and use + to add sources to it.';
        els.sourceList.appendChild(empty);
      }
      for (const childItem of [...bundle.items].reverse()) addRow(viewOf(item, childItem), { child: true, bundleItem: item });
    }
  };
  for (const item of [...items].reverse()) addRow(item);

  const sel = selectedItem();
  const siblings = sel ? containerOf(sel) : items;
  const idx = sel ? indexIn(siblings, sel) : -1;
  els.sourceUp.disabled = !sel || idx === siblings.length - 1;
  els.sourceDown.disabled = !sel || idx === 0;
  els.sourceDelete.disabled = !sel;
  els.stageEmpty.hidden = items.length > 0 || !state.ready;
}

function switchScene(id) {
  if (state.collection.currentSceneId === id) return;
  state.collection.currentSceneId = id;
  state.selectedId = null;
  changed();
}

els.sceneAdd.addEventListener('click', () => {
  const n = state.collection.scenes.length + 1;
  const scene = newScene(`Scene ${n}`);
  state.collection.scenes.push(scene);
  state.collection.currentSceneId = scene.id;
  state.selectedId = null;
  changed();
});

els.sceneDelete.addEventListener('click', () => {
  const scenes = state.collection.scenes;
  if (scenes.length <= 1) return;
  const scene = currentScene();
  if (!confirm(`Delete "${scene.name}"?`)) return;
  const i = scenes.indexOf(scene);
  scenes.splice(i, 1);
  state.collection.currentSceneId = scenes[Math.max(0, i - 1)].id;
  if (!scenes.some((s) => s.id === state.collection.programSceneId)) state.collection.programSceneId = state.collection.currentSceneId;
  state.selectedId = null;
  changed();
});

// --- Add source menu ---

els.sourceAdd.addEventListener('click', (e) => {
  e.stopPropagation();
  if (els.sourceMenu.hidden) renderSourceMenuExtras();
  els.sourceMenu.hidden = !els.sourceMenu.hidden;
});

/** Existing bundles and other scenes, offered in the Add menu. */
function renderSourceMenuExtras() {
  renderWidgetTemplateMenu();
  const box = $('sourceMenuDynamic');
  box.innerHTML = '';
  const used = new Set(currentScene().items.filter((i) => i.source.type === 'bundle').map((i) => i.source.bundleId));
  for (const b of bundles()) {
    if (used.has(b.id)) continue;
    const btn = document.createElement('button');
    btn.dataset.add = `bundle:${b.id}`;
    btn.textContent = `Bundle: ${b.name}`;
    box.appendChild(btn);
  }
  for (const sc of state.collection.scenes) {
    if (sc.id === currentScene().id) continue;
    const btn = document.createElement('button');
    btn.dataset.add = `scene:${sc.id}`;
    btn.textContent = `Scene: ${sc.name}`;
    box.appendChild(btn);
  }
  // Graphics sent from Strata (they stay linked: edits there show up here)
  const links = state.strataLinks || [];
  for (const l of links) {
    if (l.subathon) { // a Subathon graphic: Metrr can draw it live with the real timer and counts
      const live = document.createElement('button');
      live.dataset.add = `strata-live:${l.id}`;
      live.textContent = `Strata Live Subathon: ${l.name}`;
      live.title = 'The Subathon graphic from Strata, drawn here with the live subathon timer and your sub or bit count';
      box.appendChild(live);
    }
    const btn = document.createElement('button');
    btn.dataset.add = `strata:${l.id}`;
    btn.textContent = `Strata: ${l.name}${l.animated ? ' (animated)' : ''}`;
    btn.title = `${l.width}×${l.height} · from Strata${l.target === 'cutline' ? ' (sent to Cutline)' : ''} · stays up to date`;
    box.appendChild(btn);
  }
  if (!links.length && window.studio.strataList) {
    const btn = document.createElement('button');
    btn.disabled = true;
    btn.textContent = 'Strata graphic (send one with File → Send to Metrr Studio in Strata)';
    box.appendChild(btn);
  }
}

// ---- Strata Link: graphics made in Strata that stay up to date ----
const strataSource = (prep) => (prep.animated
  ? { type: 'media', paths: [prep.path], looping: true, restartOnShow: false }
  : { type: 'image', path: prep.path });

let strataSyncing = false;
let strataAgain = false;
/** Point every source that shows a Strata graphic at its newest version. */
async function syncStrata() {
  if (strataSyncing) { strataAgain = true; return; }
  strataSyncing = true;
  try {
    const links = state.strataLinks || [];
    let any = false;
    for (const item of allItems()) {
      const l = item.strata && links.find((x) => x.id === item.strata.id);
      if (!l || l.rev <= (item.strata.rev || 0)) continue;
      if (item.strata.live) { // Live Subathon: new goals / layout / style from Strata
        if (!l.subathon) continue;
        const sameSize = item.source.width === l.width && item.source.height === l.height;
        item.source = { ...item.source, subathon: l.subathon, width: l.width, height: l.height };
        item.strata = { ...item.strata, rev: l.rev };
        if (!sameSize) { state.sizes?.delete(item.id); item.pendingFit = 'auto'; }
        any = true;
        continue;
      }
      const prep = await window.studio.strataPrepare(l.id);
      const sameSize = item.strata.width === prep.width && item.strata.height === prep.height;
      item.source = strataSource(prep);
      item.strata = { id: l.id, rev: prep.rev, width: prep.width, height: prep.height };
      if (!sameSize) { state.sizes?.delete(item.id); item.pendingFit = 'auto'; }
      any = true;
    }
    if (any) changed();
  } catch (e) {
    showMessage(`Couldn't update a Strata graphic: ${cleanError(e)}`, 'error');
  } finally {
    strataSyncing = false;
    if (strataAgain) { strataAgain = false; syncStrata(); }
  }
}

function startStrataSync() {
  if (!window.studio.strataList) return;
  window.studio.onStrataLinks((list) => { state.strataLinks = list; syncStrata(); });
  // Twitch kept closing the stream: main restarts it a simpler way. Keep the Go Live button as it is meanwhile.
  window.studio.onStreamRestarting?.(() => {
    state.streamBusy = true;
  });
  window.studio.onStreamRestarted?.((info) => {
    state.streamBusy = false;
    if (info.enhanced) showMessage(`Enhanced Broadcasting: ${info.enhanced.tracks.length} tracks · ${info.enhanced.tracks.join(' · ')}`);
    showMessage(info.message, 'error');
    renderControls();
  });
  window.studio.strataList().then((list) => { state.strataLinks = list; syncStrata(); }).catch(() => {});
}
document.addEventListener('click', () => (els.sourceMenu.hidden = true));

els.sourceMenu.addEventListener('click', async (e) => {
  const kind = e.target.closest('[data-add]')?.dataset.add;
  if (!kind) return;
  els.sourceMenu.hidden = true;
  let item = null;
  if (kind === 'display') {
    const index = state.displays[0]?.index ?? 1;
    item = displayItem(index);
  } else if (kind === 'camera') {
    state.cameras = await window.studio.listCameras();
    if (!state.cameras.length) {
      showMessage('No camera found. Plug one in and try again.', 'error');
      return;
    }
    item = cameraItem(state.cameras[0].id);
    item.name = state.cameras[0].name;
  } else if (kind === 'image') {
    const path = await window.studio.pickImage();
    if (!path) return;
    item = {
      id: uid(), name: baseName(path), source: { type: 'image', path },
      transform: defaultTransform(), visible: true, locked: false, pendingFit: 'auto',
    };
  } else if (kind.startsWith('strata-live:')) {
    const link = (state.strataLinks || []).find((l) => l.id === kind.slice(12));
    if (!link?.subathon) return;
    const src = newWidgetSource({ widget: 'strata-subathon', text: '', doneText: '', width: link.width, height: link.height, look: 'clean' });
    src.subathon = link.subathon;
    src.countFrom = /bit/i.test(link.subathon.unit) ? 'bits' : /follow/i.test(link.subathon.unit) ? 'follows' : 'newSubs';
    src.countStart = 0;
    item = makeItem(`${link.name} (live)`, src, { pendingFit: 'auto', strata: { id: link.id, rev: link.rev, live: true } });
    showMessage(`Added “${link.name}” as a Live Subathon — start the timer in its properties; goals tick off as the count goes up.`);
  } else if (kind.startsWith('strata:')) {
    const link = (state.strataLinks || []).find((l) => l.id === kind.slice(7));
    if (!link) return;
    try {
      const prep = await window.studio.strataPrepare(link.id);
      item = makeItem(link.name, strataSource(prep), { pendingFit: 'auto', strata: { id: link.id, rev: prep.rev, width: prep.width, height: prep.height } });
      if (prep.animated) itemAudio(item).muted = true;
      showMessage(`Added “${link.name}” from Strata — changes you make there show up here.`);
    } catch (e) {
      showMessage(`Couldn't add it: ${cleanError(e)}`, 'error');
      return;
    }
  } else if (kind === 'gradient' || kind === 'noise') {
    item = newGeneratorItem(kind);
  } else if (kind === 'color') {
    item = {
      id: uid(), name: 'Color', source: { type: 'color', color: '#1d2333ff', width: canvasW(), height: canvasH() },
      transform: defaultTransform(), visible: true, locked: false,
    };
  } else if (kind === 'window') {
    state.windows = await window.studio.listWindows();
    const w = state.windows[0];
    item = makeItem(w ? windowLabel(w) : 'Window Capture', { type: 'window', title: w?.title || '', process: w?.process || '', cursor: true }, { pendingFit: 'fit' });
  } else if (kind === 'game') {
    item = makeItem('Game Capture', { type: 'game', mode: 'auto', title: '', process: '', cursor: false }, { pendingFit: 'fill' });
  } else if (kind === 'media') {
    const paths = await window.studio.pickFiles('media', true);
    if (!paths.length) return;
    item = makeItem(paths.length > 1 ? 'Playlist' : baseName(paths[0]), { type: 'media', paths, looping: true, restartOnShow: false }, { pendingFit: 'auto' });
    itemAudio(item);
  } else if (kind === 'slideshow') {
    const paths = await window.studio.pickFiles('image', true);
    if (!paths.length) return;
    item = makeItem('Slideshow', slideshowSource(paths, 5, false), { pendingFit: 'auto', kind: 'slideshow' });
  } else if (kind === 'bundle') {
    const bundle = { id: `bundle-${uid()}`, name: `Bundle ${bundles().length + 1}`, items: [] };
    bundles().push(bundle);
    item = makeItem(bundle.name, { type: 'bundle', bundleId: bundle.id });
    state.expanded.add(item.id);
    currentScene().items.push(item);
    state.selectedId = item.id;
    changed();
    return;
  } else if (kind.startsWith('bundle:')) {
    const bundle = bundleById(kind.slice(7));
    if (!bundle) return;
    item = makeItem(bundle.name, { type: 'bundle', bundleId: bundle.id });
    currentScene().items.push(item);
    state.selectedId = item.id;
    changed();
    return;
  } else if (kind.startsWith('scene:')) {
    const scene = state.collection.scenes.find((sc) => sc.id === kind.slice(6));
    if (!scene) return;
    item = makeItem(scene.name, { type: 'scene', sceneId: scene.id });
    currentScene().items.push(item);
    state.selectedId = item.id;
    changed();
    return;
  } else if (kind.startsWith('widget')) {
    item = makeWidgetItem(kind);
  } else if (kind === 'browser') {
    item = makeItem('Browser', {
      type: 'browser', id: `page-${uid()}`, url: '', width: 800, height: 600, css: '',
      refreshWhenShown: false, shutdownWhenHidden: false, muted: false,
    }, { pendingFit: 'center' });
  } else if (kind === 'captions') {
    // Live captions: a text source that shows what's being said (0.23).
    state.fonts = state.fonts || (await window.studio.listFonts());
    item = makeItem('Live captions', {
      type: 'text', text: '', captions: true, lines: 2, file: '', font: '', size: 44, bold: true, italic: false, color: '#ffffffff',
      gradient: '', outline: 4, outlineColor: '#000000ff', shadow: true, shadowColor: '#000000aa', align: 'center', wrap: 1400,
    }, { pendingFit: 'center' });
    if (!state.settings?.captions?.enabled) showMessage('Turn on live captions in Settings → Output → Live captions so this shows what you say.');
  } else if (kind === 'text') {
    state.fonts = state.fonts || (await window.studio.listFonts());
    item = makeItem('Text', {
      type: 'text', text: 'New text', file: '', font: '', size: 64, bold: true, italic: false, color: '#ffffffff',
      gradient: '', outline: 0, outlineColor: '#000000ff', shadow: false, shadowColor: '#000000aa', align: 'left', wrap: 0,
    }, { pendingFit: 'center' });
  }
  if (!item) return;
  // New sources go just above the selected one, or on top; with a bundle (or something in one)
  // selected, they go into that bundle.
  const sel = selectedItem();
  const target = bundleOf(sel);
  if (target) {
    target.items.push(item);
    state.expanded.add(sel.id);
  } else {
    const items = sel ? containerOf(sel) : currentScene().items;
    items.splice(sel ? indexIn(items, sel) + 1 : items.length, 0, item);
  }
  state.selectedId = item.id;
  changed();
});

const windowLabel = (w) => (w.title ? `${w.title}` : w.process);

function slideshowSource(paths, interval, shuffle) {
  return { type: 'image', path: paths[0] || '', paths: paths.slice(1), interval, shuffle };
}

function moveSelected(delta) {
  const sel = selectedItem();
  if (!sel) return;
  const items = containerOf(sel);
  const i = indexIn(items, sel);
  const j = clamp(i + delta, 0, items.length - 1);
  if (i === j) return;
  items.splice(i, 1);
  items.splice(j, 0, sel);
  changed();
}
els.sourceUp.addEventListener('click', () => moveSelected(1));
els.sourceDown.addEventListener('click', () => moveSelected(-1));

/** Forget every scene's own placement of a bundle source. */
function dropOverrides(childId, bundleId = null) {
  for (const holder of allItems()) {
    if (holder.source.type !== 'bundle' || !holder.overrides) continue;
    if (bundleId && holder.source.bundleId !== bundleId) continue;
    if (childId) delete holder.overrides[childId];
    else delete holder.overrides;
    if (holder.overrides && !Object.keys(holder.overrides).length) delete holder.overrides;
  }
}

function deleteSelected() {
  const sel = selectedItem();
  if (!sel) return;
  const items = containerOf(sel);
  items.splice(indexIn(items, sel), 1);
  if (sel.holder) dropOverrides(sel.id);
  state.selectedId = null;
  changed();
}
els.sourceDelete.addEventListener('click', deleteSelected);

// ---------------------------------------------------------------------------
// Right-click menus
// ---------------------------------------------------------------------------

/**
 * Show a menu at (x, y). Entries: { label, action, hint, disabled, danger, checked, submenu } or '-'.
 */
function showContextMenu(x, y, entries) {
  closeContextMenu();
  const build = (list) => {
    const menu = document.createElement('div');
    menu.className = 'ctx-menu';
    for (const entry of list.filter(Boolean)) {
      if (entry === '-') {
        menu.insertAdjacentHTML('beforeend', '<div class="ctx-sep"></div>');
        continue;
      }
      const row = document.createElement('button');
      row.className = `ctx-item${entry.danger ? ' danger' : ''}${entry.submenu ? ' has-sub' : ''}`;
      row.disabled = Boolean(entry.disabled);
      row.innerHTML = `<span class="ctx-check">${entry.checked ? '✓' : ''}</span><span class="ctx-label"></span><span class="ctx-hint"></span>`;
      row.querySelector('.ctx-label').textContent = entry.label;
      row.querySelector('.ctx-hint').textContent = entry.submenu ? '›' : entry.hint || '';
      if (entry.submenu) {
        const sub = build(entry.submenu);
        sub.classList.add('ctx-sub');
        row.appendChild(sub);
        row.addEventListener('mouseenter', () => {
          sub.style.display = 'block';
          const r = sub.getBoundingClientRect();
          if (r.right > window.innerWidth - 4) sub.classList.add('left');
          if (r.bottom > window.innerHeight - 4) sub.style.top = `${window.innerHeight - 4 - r.bottom}px`;
        });
        row.addEventListener('mouseleave', () => (sub.style.display = ''));
      } else {
        row.addEventListener('click', (e) => {
          e.stopPropagation();
          closeContextMenu();
          entry.action?.();
        });
      }
      menu.appendChild(row);
    }
    return menu;
  };
  const menu = build(entries);
  menu.id = 'ctxMenu';
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 4)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 4)}px`;
}

function closeContextMenu() {
  document.getElementById('ctxMenu')?.remove();
}
window.addEventListener('mousedown', (e) => {
  if (!e.target.closest('.ctx-menu')) closeContextMenu();
});
window.addEventListener('keydown', (e) => e.key === 'Escape' && closeContextMenu(), true);
window.addEventListener('blur', closeContextMenu);
window.addEventListener('resize', closeContextMenu);

// --- Source actions (shared by the Sources list, the canvas and keyboard) ----------

/** A copy of a source with fresh ids (a browser copy gets its own page). */
function cloneItem(item) {
  // A copy of what you see in this scene (a bundle source's per-scene placement included).
  const copy = structuredClone(raw(item));
  copy.transform = { ...item.transform };
  copy.visible = item.visible;
  copy.id = uid();
  if (copy.source.type === 'browser' || copy.source.type === 'widget') copy.source.id = `page-${uid()}`;
  return copy;
}

function moveItemTo(item, container, index) {
  const from = containerOf(item);
  const seen = { transform: { ...item.transform }, visible: item.visible };
  item = raw(item);
  const i = from.indexOf(item);
  if (i >= 0) from.splice(i, 1);
  const wasInBundle = from !== currentScene().items && bundles().some((b) => b.items === from);
  if (wasInBundle && container !== from) {
    Object.assign(item, seen);
    dropOverrides(item.id);
  }
  if (from === container && i >= 0 && i < index) index -= 1;
  container.splice(Math.max(0, Math.min(index, container.length)), 0, item);
}

function reorder(item, how) {
  const list = containerOf(item);
  item = raw(item);
  const i = list.indexOf(item);
  const target = { front: list.length - 1, forward: i + 1, backward: i - 1, back: 0 }[how];
  const j = Math.max(0, Math.min(list.length - 1, target));
  if (i === j) return;
  list.splice(i, 1);
  list.splice(j, 0, item);
  changed();
}

function renameItem(item) {
  const li = [...els.sourceList.children].find((x) => x.dataset.id === item.id);
  if (li) {
    startRename(li, bundleOf(item)?.name ?? item.name, (name) => {
      if (name) {
        P('pName').value = name;
        state.selectedId = item.id;
        P('pName').dispatchEvent(new Event('input'));
      } else changed();
    });
  } else {
    P('pName').focus();
    P('pName').select();
  }
}

function pasteItem() {
  if (!state.clipboard) return;
  const copy = cloneItem(state.clipboard);
  copy.transform.x += 20;
  copy.transform.y += 20;
  const sel = selectedItem();
  const bundle = bundleOf(sel);
  if (bundle && copy.source.type !== 'bundle') bundle.items.push(copy);
  else {
    const list = sel ? containerOf(sel) : currentScene().items;
    if (copy.source.type === 'bundle' && list !== currentScene().items) currentScene().items.push(copy);
    else list.splice(sel ? indexIn(list, sel) + 1 : list.length, 0, copy);
  }
  state.selectedId = copy.id;
  changed();
}

function sourceMenuEntries(item) {
  const isLayer = ['bundle', 'scene'].includes(item.source.type);
  const inBundle = !currentScene().items.includes(raw(item));
  const otherBundles = sceneBundles().filter((b) => !b.items.includes(raw(item)));
  const otherScenes = state.collection.scenes.filter((sc) => sc.id !== currentScene().id);
  const t = (fn) => () => {
    if (item.locked) return showMessage('Unlock the source first.');
    fn();
    changed();
  };
  const box = () => itemBox(item);
  return [
    isPausedSource(item) && { label: 'Turn back on (paused after a crash)', action: () => resumePaused(JSON.stringify(item.source)) },
    isPausedSource(item) && '-',
    item.strata && { label: 'Edit in Strata', action: async () => {
      if (!(await window.studio.strataEdit(item.strata.id))) showMessage('Strata doesn’t know where that graphic’s document is (save it in Strata first).', 'error');
    } },
    item.strata && '-',
    { label: 'Rename', hint: 'F2', action: () => renameItem(item) },
    { label: item.visible ? 'Hide' : 'Show', action: () => ((item.visible = !item.visible), changed()) },
    { label: item.locked ? 'Unlock' : 'Lock', action: () => ((item.locked = !item.locked), changed()) },
    item.source.type === 'camera' && item.source.device && { label: 'Keep camera on', checked: isCameraKept(item.source.device), action: () => setCameraKept(item.source.device, !isCameraKept(item.source.device), cameraName(item)) },
    '-',
    { label: 'Copy', hint: 'Ctrl+C', action: () => (state.clipboard = cloneItem(item)) },
    { label: 'Paste', hint: 'Ctrl+V', disabled: !state.clipboard, action: pasteItem },
    { label: 'Duplicate', hint: 'Ctrl+D', disabled: item.source.type === 'bundle', action: () => {
      const copy = cloneItem(item);
      const list = containerOf(item);
      list.splice(indexIn(list, item) + 1, 0, copy);
      state.selectedId = copy.id;
      changed();
    } },
    !isLayer && { label: 'Copy position & size', action: () => (state.clipboardTransform = { ...item.transform }) },
    !isLayer && { label: 'Paste position & size', disabled: !state.clipboardTransform, action: t(() => (item.transform = { ...state.clipboardTransform })) },
    '-',
    { label: 'Order', submenu: [
      { label: 'Bring to front', hint: 'Ctrl+Shift+↑', action: () => reorder(item, 'front') },
      { label: 'Bring forward', hint: 'Ctrl+↑', action: () => reorder(item, 'forward') },
      { label: 'Send backward', hint: 'Ctrl+↓', action: () => reorder(item, 'backward') },
      { label: 'Send to back', hint: 'Ctrl+Shift+↓', action: () => reorder(item, 'back') },
    ] },
    !isLayer && { label: 'Position', submenu: [
      { label: 'Fit to screen', action: t(() => fitItem(item, 'fit')) },
      { label: 'Stretch to screen', action: t(() => fitItem(item, 'fill')) },
      { label: 'Center', action: t(() => { const b = box(); if (b) { item.transform.x = (canvasW() - b.w) / 2; item.transform.y = (canvasH() - b.h) / 2; } }) },
      { label: 'Center horizontally', action: t(() => { const b = box(); if (b) item.transform.x = (canvasW() - b.w) / 2; }) },
      { label: 'Center vertically', action: t(() => { const b = box(); if (b) item.transform.y = (canvasH() - b.h) / 2; }) },
      '-',
      { label: 'Top left', action: t(() => { item.transform.x = 0; item.transform.y = 0; }) },
      { label: 'Top right', action: t(() => { const b = box(); if (b) { item.transform.x = canvasW() - b.w; item.transform.y = 0; } }) },
      { label: 'Bottom left', action: t(() => { const b = box(); if (b) { item.transform.x = 0; item.transform.y = canvasH() - b.h; } }) },
      { label: 'Bottom right', action: t(() => { const b = box(); if (b) { item.transform.x = canvasW() - b.w; item.transform.y = canvasH() - b.h; } }) },
      '-',
      { label: 'Original size', action: t(() => (item.transform = defaultTransform())) },
    ] },
    item.holder && { label: 'Placement', submenu: [
      { label: 'Position separately in this scene', checked: !!overrideOf(item.holder, raw(item)), disabled: !!overrideOf(item.holder, raw(item)), action: () => {
        ensureOverride(item.holder, raw(item));
        showMessage(`“${item.name}” can now sit somewhere else in ${currentScene().name} without moving it in other scenes.`);
        changed();
      } },
      { label: 'Use the shared position', checked: !overrideOf(item.holder, raw(item)), disabled: !overrideOf(item.holder, raw(item)) || perScene(item.holder), action: () => {
        delete item.holder.overrides[raw(item).id];
        if (!Object.keys(item.holder.overrides).length) delete item.holder.overrides;
        changed();
      } },
      { label: 'Make this the shared position', disabled: !overrideOf(item.holder, raw(item)), action: () => {
        const plain = raw(item);
        const ov = overrideOf(item.holder, plain);
        plain.transform = { ...ov.transform };
        plain.visible = ov.visible ?? plain.visible;
        if (!perScene(item.holder)) delete item.holder.overrides[plain.id];
        changed();
      } },
    ] },
    !isLayer && { label: 'Move to', submenu: [
      { label: `This scene only (${currentScene().name})`, checked: !inBundle, disabled: !inBundle, action: () => (moveItemTo(item, currentScene().items, currentScene().items.length), changed()) },
      ...otherBundles.map((b) => ({ label: `Bundle: ${b.name}`, action: () => {
        moveItemTo(item, b.items, b.items.length);
        const holder = currentScene().items.find((i) => i.source.bundleId === b.id);
        if (holder) state.expanded.add(holder.id);
        changed();
      } })),
      '-',
      { label: 'New bundle with this source', action: () => {
        const bundle = { id: `bundle-${uid()}`, name: `Bundle ${bundles().length + 1}`, items: [] };
        bundles().push(bundle);
        const holder = makeItem(bundle.name, { type: 'bundle', bundleId: bundle.id });
        const list = containerOf(item);
        const at = list === currentScene().items ? indexIn(list, item) : currentScene().items.length;
        currentScene().items.splice(at, 0, holder);
        moveItemTo(item, bundle.items, 0);
        state.expanded.add(holder.id);
        changed();
      } },
    ] },
    otherScenes.length && { label: 'Copy to scene', submenu: otherScenes.map((sc) => ({ label: sc.name, action: () => {
      sc.items.push(item.source.type === 'bundle' ? { ...cloneItem(item), source: { ...item.source } } : cloneItem(item));
      showMessage(`Copied “${item.name}” to ${sc.name}.`);
      changed();
    } })) },
    ...widgetMenuEntries(item),
    item.source.type === 'browser' && '-',
    item.source.type === 'browser' && { label: 'Refresh page', action: () => window.studio.refreshBrowser(item.source.id) },
    item.source.type === 'browser' && { label: 'Interact…', action: () => openInteract(item) },
    '-',
    { label: inBundle ? 'Remove from bundle' : 'Remove', hint: 'Del', danger: true, action: () => {
      state.selectedId = item.id;
      deleteSelected();
    } },
  ];
}

function openSourceMenu(e, item) {
  e.preventDefault();
  if (item) {
    state.selectedId = item.id;
    changed({ props: true });
    showContextMenu(e.clientX, e.clientY, sourceMenuEntries(item));
  } else {
    showContextMenu(e.clientX, e.clientY, [
      { label: 'Add source…', action: () => {
        renderSourceMenuExtras();
        els.sourceMenu.hidden = false;
      } },
      { label: 'Paste', hint: 'Ctrl+V', disabled: !state.clipboard, action: pasteItem },
    ]);
  }
}

function sceneMenuEntries(scene) {
  const scenes = state.collection.scenes;
  const i = scenes.indexOf(scene);
  const move = (d) => () => {
    scenes.splice(i, 1);
    scenes.splice(i + d, 0, scene);
    changed();
  };
  return [
    { label: 'Rename', action: () => {
      const li = els.sceneList.children[i];
      startRename(li, scene.name, (name) => {
        if (name) scene.name = name;
        changed();
      });
    } },
    { label: 'Duplicate', action: () => {
      const copy = { ...structuredClone(scene), id: uid(), name: `${scene.name} (copy)` };
      copy.items = scene.items.map((it) => (it.source.type === 'bundle' ? { ...structuredClone(it), id: uid() } : cloneItem(it)));
      scenes.splice(i + 1, 0, copy);
      changed();
    } },
    studioOn() && { label: 'Send to Program', disabled: scene.id === programScene().id, action: () => {
      switchScene(scene.id);
      sendToProgram(false);
    } },
    '-',
    { label: 'Move up', disabled: i === 0, action: move(-1) },
    { label: 'Move down', disabled: i === scenes.length - 1, action: move(1) },
    '-',
    { label: 'Delete', danger: true, disabled: scenes.length <= 1, action: () => {
      state.collection.currentSceneId = scene.id;
      els.sceneDelete.click();
    } },
  ];
}

// --- Drag and drop in the Sources and Scenes lists ------------------------------

const dnd = { id: null, kind: null };

function clearDropMarks() {
  for (const el of document.querySelectorAll('.drop-above, .drop-below, .drop-into')) el.classList.remove('drop-above', 'drop-below', 'drop-into');
}

/** Where a drop on a source row would put the dragged item. */
function sourceDropTarget(li, e) {
  const target = editableItems().find((i) => i.id === li.dataset.id);
  const dragged = editableItems().find((i) => i.id === dnd.id);
  if (!target || !dragged || target === dragged) return null;
  const r = li.getBoundingClientRect();
  const y = (e.clientY - r.top) / r.height;
  const bundle = bundleOf(target);
  // The middle of a bundle row drops *into* the bundle (not bundles into bundles).
  if (bundle && y > 0.3 && y < 0.7 && dragged.source.type !== 'bundle') {
    return { mark: 'drop-into', container: bundle.items, index: bundle.items.length, holder: target };
  }
  let container = containerOf(target);
  if (dragged.source.type === 'bundle' && container !== currentScene().items) return null;
  // The list shows the top layer first, so "above" a row means later in the array.
  const idx = indexIn(container, target);
  return y < 0.5
    ? { mark: 'drop-above', container, index: idx + 1 }
    : { mark: 'drop-below', container, index: idx };
}

function wireSourceRowDnd(li, item) {
  li.draggable = true;
  li.addEventListener('dragstart', (e) => {
    dnd.id = item.id;
    dnd.kind = 'source';
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', item.id);
    li.classList.add('dragging');
  });
  li.addEventListener('dragend', () => {
    dnd.id = null;
    li.classList.remove('dragging');
    clearDropMarks();
  });
  li.addEventListener('dragover', (e) => {
    if (dnd.kind !== 'source') return;
    const target = sourceDropTarget(li, e);
    clearDropMarks();
    if (!target) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    li.classList.add(target.mark);
  });
  li.addEventListener('dragleave', () => li.classList.remove('drop-above', 'drop-below', 'drop-into'));
  li.addEventListener('drop', (e) => {
    e.preventDefault();
    const target = sourceDropTarget(li, e);
    const dragged = editableItems().find((i) => i.id === dnd.id);
    clearDropMarks();
    if (!target || !dragged) return;
    moveItemTo(dragged, target.container, target.index);
    if (target.holder) state.expanded.add(target.holder.id);
    state.selectedId = dragged.id;
    changed();
  });
}

function wireSceneRowDnd(li, scene) {
  li.draggable = true;
  li.addEventListener('dragstart', (e) => {
    dnd.id = scene.id;
    dnd.kind = 'scene';
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', scene.id);
    li.classList.add('dragging');
  });
  li.addEventListener('dragend', () => {
    dnd.id = null;
    li.classList.remove('dragging');
    clearDropMarks();
  });
  li.addEventListener('dragover', (e) => {
    if (dnd.kind !== 'scene' || dnd.id === scene.id) return;
    e.preventDefault();
    const r = li.getBoundingClientRect();
    clearDropMarks();
    li.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-above' : 'drop-below');
  });
  li.addEventListener('drop', (e) => {
    e.preventDefault();
    const scenes = state.collection.scenes;
    const dragged = scenes.find((s) => s.id === dnd.id);
    clearDropMarks();
    if (!dragged || dragged === scene) return;
    const r = li.getBoundingClientRect();
    scenes.splice(scenes.indexOf(dragged), 1);
    const at = scenes.indexOf(scene) + (e.clientY < r.top + r.height / 2 ? 0 : 1);
    scenes.splice(at, 0, dragged);
    changed();
  });
}

// ---------------------------------------------------------------------------
// Properties panel
// ---------------------------------------------------------------------------

const P = (id) => $(id);
const round = (v) => Math.round(v * 100) / 100;

function setValue(id, value) {
  const el = P(id);
  if (document.activeElement === el) return; // don't fight the user's typing
  el.value = value;
}

function renderProps() {
  const item = selectedItem();
  els.propsEmpty.hidden = Boolean(item);
  els.propsBody.hidden = !item;
  if (!item) return;

  const kind = itemKind(item);
  for (const el of els.propsBody.querySelectorAll('[data-for]')) {
    el.hidden = !el.dataset.for.split(' ').includes(kind);
  }
  const layer = kind === 'bundle' || kind === 'scene';
  for (const el of els.propsBody.querySelectorAll('[data-xf]')) el.hidden = layer;
  renderMoveTo(item, layer);
  if (kind === 'bundle') renderBundleProps(item);
  if (kind === 'scene') renderSceneRefProps(item);

  setValue('pName', bundleOf(item)?.name ?? item.name);
  P('pRecordOwn').checked = recordsOwn(raw(item));
  renderIsoAudio(item);
  P('pRecordOwnHint').textContent = state.settings?.editableRecording ? '' : '(turn on Editable recording in Settings → Output)';
  const t = item.transform;
  const box = itemBox(item);
  setValue('pX', Math.round(t.x));
  setValue('pY', Math.round(t.y));
  setValue('pW', box ? Math.round(box.w) : '');
  setValue('pH', box ? Math.round(box.h) : '');
  setValue('pRot', round(t.rotation));
  setValue('pCropL', Math.round(t.cropLeft));
  setValue('pCropT', Math.round(t.cropTop));
  setValue('pCropR', Math.round(t.cropRight));
  setValue('pCropB', Math.round(t.cropBottom));
  setValue('pRadius', Math.round(raw(item).cornerRadius || 0));
  setValue('pRadiusRange', Math.min(200, Math.round(raw(item).cornerRadius || 0)));

  if (item.source.type === 'display') {
    const sel = P('pDisplay');
    sel.innerHTML = '';
    for (const d of state.displays) {
      const opt = document.createElement('option');
      opt.value = String(d.index);
      opt.textContent = `${d.index}: ${d.name} (${d.width}×${d.height})`;
      sel.appendChild(opt);
    }
    sel.value = String(item.source.displayIndex);
  } else if (item.source.type === 'camera') {
    const sel = P('pCamera');
    sel.innerHTML = '';
    const cams = [...state.cameras];
    if (item.source.device && !cams.some((c) => c.id === item.source.device)) {
      cams.push({ id: item.source.device, name: 'Not connected' });
    }
    for (const c of cams) {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = c.name;
      sel.appendChild(opt);
    }
    sel.value = item.source.device;
    const mode = `${item.source.width}x${item.source.height}@${item.source.fps}`;
    P('pCamMode').value = [...P('pCamMode').options].some((o) => o.value === mode) ? mode : '0x0@0';
    const kept = isCameraKept(item.source.device);
    P('pCamKeep').checked = kept;
    P('pCamDeactivate').checked = !kept && item.source.deactivateWhenHidden !== false;
    P('pCamDeactivate').disabled = kept;
    renderCameraSound(item);
  } else if (kind === 'window' || kind === 'game') {
    renderWindowProps(item);
  } else if (kind === 'media' || kind === 'slideshow') {
    renderFileProps(item, kind);
  } else if (kind === 'text') {
    renderTextProps(item);
  } else if (kind === 'browser') {
    renderBrowserProps(item);
  } else if (kind === 'widget') {
    renderWidgetProps(item);
  } else if (item.source.type === 'image') {
    P('pImagePath').textContent = ltr(item.source.path);
    P('pImagePath').title = item.source.path;
  } else if (item.source.type === 'color') {
    const hex = item.source.color.replace('#', '');
    setValue('pColor', `#${hex.slice(0, 6)}`);
    setValue('pAlpha', Math.round((parseInt(hex.slice(6, 8) || 'ff', 16) / 255) * 100));
    setValue('pColorW', item.source.width);
    setValue('pColorH', item.source.height);
  }

  renderExtras(item);

  const err = state.errors.get(item.id);
  els.pError.hidden = !err;
  els.pError.textContent = err || '';
}

// --- A camera's sound --------------------------------------------------------------------------
// Capture cards (Elgato 4K S…) and many webcams send sound as a separate audio input. Its strip
// is a normal input strip tagged with the camera it belongs to (`camera: <device id>`).

const cameraStrip = (src) => state.collection.audio.find((a) => a.kind === 'input' && a.camera && a.camera === src.device);

/** The audio input that most likely belongs to this camera, by shared words in their names. */
function guessCameraSound(src) {
  const camName = state.cameras.find((c) => c.id === src.device)?.name || '';
  const generic = new Set(['camera', 'webcam', 'video', 'capture', 'usb', 'hd', 'device', 'audio', 'digital', 'interface', 'microphone', 'mic', 'input']);
  const words = (t) => t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !generic.has(w));
  const want = new Set(words(camName));
  let best = null;
  for (const d of state.audioDevices?.inputs || []) {
    const score = words(d.name).filter((w) => want.has(w)).length;
    if (score > 0 && (!best || score > best.score)) best = { name: d.name, score };
  }
  return best?.name || '';
}

function renderCameraSound(item) {
  const src = item.source;
  const sel = P('pCamSound');
  const linked = cameraStrip(src);
  const guess = guessCameraSound(src);
  sel.innerHTML = '<option value="">No sound</option>';
  const names = (state.audioDevices?.inputs || []).map((d) => d.name);
  if (linked?.device && !names.includes(linked.device)) names.unshift(linked.device);
  for (const name of names) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name === guess ? `${name} (looks like this camera's)` : name;
    sel.appendChild(opt);
  }
  sel.value = linked ? linked.device : '';
  const hint = P('pCamSoundHint');
  hint.hidden = Boolean(linked) || !guess;
  hint.textContent = guess ? `Its sound is probably “${guess}”. Pick it above to add it to the Audio Mixer.` : '';
}

P('pCamSound').addEventListener('change', () => {
  const item = selectedItem();
  if (!item || item.source.type !== 'camera') return;
  const src = item.source;
  const device = P('pCamSound').value;
  const linked = cameraStrip(src);
  if (linked && device) {
    linked.device = device;
  } else if (linked) {
    state.collection.audio = state.collection.audio.filter((a) => a !== linked);
  } else if (device) {
    state.collection.audio.push({ id: uid(), name: item.name, kind: 'input', device, volumeDb: 0, muted: false, tracks: 1, filters: {}, camera: src.device });
    showMessage(`Added “${item.name}” to the Audio Mixer.`);
  }
  audioChanged();
  renderMixer();
  renderProps();
});

function onProp(id, fn, event = 'input') {
  P(id).addEventListener(event, () => {
    const item = selectedItem();
    if (!item) return;
    const el = P(id);
    const num = Number(el.value);
    if (el.type === 'number' && (el.value === '' || !Number.isFinite(num))) return;
    fn(item, el.type === 'number' ? num : el.value);
    changed({ props: false });
  });
}

onProp('pName', (item, v) => {
  item.name = v;
  // A bundle has one name everywhere it's used.
  const bundle = bundleOf(item);
  if (bundle) {
    bundle.name = v;
    for (const other of allItems()) if (other.source.type === 'bundle' && other.source.bundleId === bundle.id) other.name = v;
  }
});
onProp('pX', (item, v) => (item.transform.x = v));
onProp('pY', (item, v) => (item.transform.y = v));
onProp('pRot', (item, v) => (item.transform.rotation = v));
onProp('pW', (item, v) => {
  const c = croppedSize(item);
  if (c && v > 0) item.transform.scaleX = v / c.w;
});
onProp('pH', (item, v) => {
  const c = croppedSize(item);
  if (c && v > 0) item.transform.scaleY = v / c.h;
});
// Crop keeps the on-canvas scale; the box shrinks as you crop, like OBS.
onProp('pCropL', (item, v) => (item.transform.cropLeft = Math.max(0, v)));
onProp('pCropT', (item, v) => (item.transform.cropTop = Math.max(0, v)));
onProp('pCropR', (item, v) => (item.transform.cropRight = Math.max(0, v)));
onProp('pCropB', (item, v) => (item.transform.cropBottom = Math.max(0, v)));
onProp('pRadius', (item, v) => {
  raw(item).cornerRadius = clamp(Math.round(v), 0, 2000);
  P('pRadiusRange').value = String(Math.min(200, raw(item).cornerRadius));
});
onProp('pRadiusRange', (item, v) => {
  raw(item).cornerRadius = clamp(Math.round(Number(v)), 0, 2000);
  P('pRadius').value = String(raw(item).cornerRadius);
});

onProp('pDisplay', (item, v) => (item.source = { type: 'display', displayIndex: Number(v) }), 'change');

onProp('pCamera', (item, v) => {
  const cam = state.cameras.find((c) => c.id === v);
  if (cam && state.cameras.some((c) => c.name === item.name)) item.name = cam.name;
  item.source = { ...item.source, device: v };
}, 'change');
onProp('pCamMode', (item, v) => {
  const [size, fps] = v.split('@');
  const [width, height] = size.split('x').map(Number);
  item.source = { ...item.source, width, height, fps: Number(fps) };
}, 'change');
P('pCamKeep').addEventListener('change', () => {
  const item = selectedItem();
  if (!item?.source.device) return;
  setCameraKept(item.source.device, P('pCamKeep').checked, cameraName(item));
});
P('pCamDeactivate').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  item.source = { ...item.source, deactivateWhenHidden: P('pCamDeactivate').checked };
  changed({ props: false });
});

function colorFromInputs(item) {
  const rgb = P('pColor').value.replace('#', '');
  const alpha = clamp(Number(P('pAlpha').value) || 0, 0, 100);
  const a = Math.round((alpha / 100) * 255).toString(16).padStart(2, '0');
  item.source = { ...item.source, color: `#${rgb}${a}` };
}
onProp('pColor', (item) => colorFromInputs(item));
onProp('pAlpha', (item) => colorFromInputs(item));
onProp('pColorW', (item, v) => v >= 1 && (item.source = { ...item.source, width: Math.round(v) }));
onProp('pColorH', (item, v) => v >= 1 && (item.source = { ...item.source, height: Math.round(v) }));

P('pImageBrowse').addEventListener('click', async () => {
  const item = selectedItem();
  if (!item) return;
  const path = await window.studio.pickImage();
  if (!path) return;
  if (item.name === baseName(item.source.path)) item.name = baseName(path);
  item.source = { type: 'image', path };
  item.pendingFit = 'auto';
  state.sizes.delete(item.id);
  changed();
});

for (const [id, mode] of [['pFit', 'fit'], ['pStretch', 'fill']]) {
  P(id).addEventListener('click', () => {
    const item = selectedItem();
    if (item && fitItem(item, mode)) changed();
  });
}
P('pCenter').addEventListener('click', () => {
  const item = selectedItem();
  const box = item && itemBox(item);
  if (!box) return;
  item.transform.x = (canvasW() - box.w) / 2;
  item.transform.y = (canvasH() - box.h) / 2;
  changed();
});
P('pReset').addEventListener('click', () => {
  const item = selectedItem();
  if (!item) return;
  item.transform = defaultTransform();
  changed();
});

// --- Window + game capture ---------------------------------------------------

function fillWindowSelect(sel, current, blank) {
  sel.innerHTML = '';
  const list = [...(state.windows || [])];
  const key = (w) => `${w.process}\u0000${w.title}`;
  if (current.process && !list.some((w) => key(w) === key(current))) list.unshift({ ...current, missing: true });
  if (blank) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = blank;
    sel.appendChild(opt);
  }
  for (const w of list) {
    const opt = document.createElement('option');
    opt.value = key(w);
    opt.textContent = `[${w.process}] ${w.title}${w.missing ? ' (not open)' : ''}`;
    sel.appendChild(opt);
  }
  sel.value = current.process ? key(current) : '';
}

function renderWindowProps(item) {
  const src = item.source;
  P('pCursor').checked = Boolean(src.cursor);
  // "Capture its sound" = an App Audio strip for this window's app exists in the mixer.
  const proc = src.type === 'window' || src.mode === 'window' ? src.process : '';
  P('pAppSound').disabled = !proc;
  P('pAppSound').checked = Boolean(proc) && state.collection.audio.some((a) => a.kind === 'app' && a.device.toLowerCase() === proc.toLowerCase());
  P('pAppSoundField').title = proc
    ? `Adds an App Audio strip for ${proc} in the mixer (like OBS's “Capture audio”)`
    : 'Pick a specific window first';
  if (src.type === 'window') {
    fillWindowSelect(P('pWindow'), src, state.windows?.length ? '' : 'No windows found');
  } else {
    P('pGameMode').value = src.mode === 'window' ? 'window' : 'auto';
    const specific = src.mode === 'window';
    P('pGameWindowField').hidden = !specific;
    P('pGameNote').textContent = specific
      ? 'Captures this game whenever it is running, even if it restarts.'
      : 'Captures whatever game is fullscreen on your screen and switches by itself when you change games.';
    if (specific) fillWindowSelect(P('pGameWindow'), src, 'Choose a window');
  }
}

async function refreshWindows() {
  state.windows = await window.studio.listWindows();
  renderProps();
}
P('pWindowRefresh').addEventListener('click', refreshWindows);
P('pGameWindowRefresh').addEventListener('click', refreshWindows);
P('pWindow').addEventListener('focus', refreshWindows);
P('pGameWindow').addEventListener('focus', refreshWindows);

function pickWindow(selId) {
  P(selId).addEventListener('change', () => {
    const item = selectedItem();
    if (!item) return;
    const [process = '', title = ''] = P(selId).value.split('\u0000');
    const oldLabel = windowLabel(item.source);
    item.source = { ...item.source, process, title };
    if (item.source.type === 'window' && (item.name === oldLabel || item.name === 'Window Capture') && process) {
      item.name = windowLabel(item.source);
    }
    item.pendingFit = 'fit';
    state.sizes.delete(item.id);
    changed();
  });
}
pickWindow('pWindow');
pickWindow('pGameWindow');

P('pGameMode').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  item.source = { ...item.source, mode: P('pGameMode').value };
  if (item.source.mode === 'window' && !state.windows) refreshWindows();
  changed();
});
P('pAppSound').addEventListener('change', () => {
  const item = selectedItem();
  const proc = item?.source.process;
  if (!item || !proc) return;
  const same = (a) => a.kind === 'app' && a.device.toLowerCase() === proc.toLowerCase();
  if (P('pAppSound').checked) {
    if (!state.collection.audio.some(same)) {
      state.collection.audio.push({ id: uid(), name: item.name, kind: 'app', device: proc, volumeDb: 0, muted: false, tracks: 1, filters: {} });
      showMessage(`Added “${item.name}” to the Audio Mixer: ${proc}'s sound.`);
    }
  } else {
    state.collection.audio = state.collection.audio.filter((a) => !same(a));
  }
  audioChanged();
  renderMixer();
});

const ISO_TYPES = ['camera', 'display', 'window', 'game', 'media'];
/** Editable recording: captures (screen, window, game, cameras, capture cards) are recorded on
 *  their own unless you untick them; media files only if you tick them (the file is copied anyway). */
const recordsOwn = (item) => ISO_TYPES.includes(item.source.type) && (item.recordOwn ?? item.source.type !== 'media');
P('pRecordOwn').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  raw(item).recordOwn = P('pRecordOwn').checked;
  renderIsoAudio(item);
  changed({ props: false });
});

// --- Sound in a source's own file (0.23) ---------------------------------------------------------
// `isoAudio` on the item: unset = automatic, 'none' = video only, else a mixer strip id.
/** The strip Automatic picks: the source's own sound (a media file, a camera's linked strip),
 *  else a strip with the same name, else one whose device is named after the source. */
function autoIsoAudio(item) {
  if (item.source.type === 'media' && item.audio) return { id: item.id, name: item.name || 'Media' };
  const strips = state.collection.audio.filter((a) => a.monitor !== 'only');
  const pick = (a) => (a ? { id: a.id, name: a.name || a.kind } : null);
  if (item.source.type === 'camera') {
    const linked = cameraStrip(item.source);
    if (linked) return pick(linked);
  }
  const name = String(item.name || '').trim().toLowerCase();
  if (!name) return null;
  return pick(strips.find((a) => String(a.name || '').trim().toLowerCase() === name)) || pick(strips.find((a) => a.kind === 'input' && String(a.device || '').toLowerCase().includes(name)));
}
/** The strip whose sound goes in this source's file: { id, name } or null. */
function isoAudioOf(item) {
  const v = item.isoAudio;
  if (v === 'none') return null;
  if (v) {
    const a = state.collection.audio.find((x) => x.id === v);
    if (a) return { id: a.id, name: a.name || a.kind };
    if (item.source.type === 'media' && v === item.id && item.audio) return { id: item.id, name: item.name || 'Media' };
  }
  return autoIsoAudio(item);
}
function renderIsoAudio(item) {
  const it = raw(item);
  const row = P('pIsoAudioRow');
  if (!it?.source || !ISO_TYPES.includes(it.source.type)) return;
  row.hidden = !recordsOwn(it);
  const sel = P('pIsoAudio');
  const auto = autoIsoAudio(it);
  const opts = [['', `Automatic (${auto ? auto.name : 'none found'})`], ['none', 'None (video only)']];
  if (it.source.type === 'media' && it.audio) opts.push([it.id, `${it.name || 'This file'}'s own sound`]);
  for (const a of state.collection.audio) if (a.monitor !== 'only') opts.push([a.id, a.name || a.kind]);
  sel.innerHTML = '';
  for (const [v, label] of opts) sel.add(new Option(label, v));
  sel.value = it.isoAudio && opts.some(([v]) => v === it.isoAudio) ? it.isoAudio : '';
}
P('pIsoAudio').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  const v = P('pIsoAudio').value;
  if (v) raw(item).isoAudio = v;
  else delete raw(item).isoAudio;
  changed({ props: false });
});

P('pCursor').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  item.source = { ...item.source, cursor: P('pCursor').checked };
  changed({ props: false });
});

// --- Media + slideshow -------------------------------------------------------

const itemFiles = (item) => (itemKind(item) === 'slideshow' ? [item.source.path, ...(item.source.paths || [])].filter(Boolean) : item.source.paths || []);

function setItemFiles(item, files) {
  if (itemKind(item) === 'slideshow') {
    item.source = slideshowSource(files, item.source.interval ?? 5, Boolean(item.source.shuffle));
  } else {
    item.source = { ...item.source, paths: files };
  }
  changed();
}

function renderFileProps(item, kind) {
  const files = itemFiles(item);
  P('pFilesLabel').textContent = kind === 'slideshow' ? 'Images' : files.length > 1 ? 'Playlist' : 'File';
  P('pFilesAdd').textContent = kind === 'slideshow' ? 'Add images' : 'Add files';
  const list = P('pFiles');
  list.innerHTML = '';
  if (!files.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No files yet.';
    list.appendChild(li);
  }
  files.forEach((f, i) => {
    const li = document.createElement('li');
    li.title = f;
    li.innerHTML = `<span class="num">${i + 1}</span><span class="fname"></span>
      <button class="item-btn" data-act="up" title="Move up"><svg viewBox="0 0 16 16"><path d="M8 13V3M4 7l4-4 4 4"/></svg></button>
      <button class="item-btn" data-act="remove" title="Remove">${ICONS.close}</button>`;
    li.querySelector('.fname').textContent = baseName(f);
    li.querySelector('[data-act="up"]').disabled = i === 0;
    li.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (!act) return;
      const next = [...files];
      if (act === 'remove') next.splice(i, 1);
      if (act === 'up' && i > 0) [next[i - 1], next[i]] = [next[i], next[i - 1]];
      setItemFiles(item, next);
    });
    list.appendChild(li);
  });

  if (kind === 'media') {
    P('pLoop').checked = item.source.looping !== false;
    P('pRestart').checked = Boolean(item.source.restartOnShow);
    const a = itemAudio(item);
    P('pAudioVol').value = String(a.volumeDb);
    P('pAudioDb').textContent = fmtDb(a.volumeDb);
    const mute = P('pAudioMute');
    mute.innerHTML = a.muted ? ICONS.mute : ICONS.speaker;
    mute.classList.toggle('muted', a.muted);
    mute.title = a.muted ? 'Unmute' : 'Mute';
    const tracks = P('pAudioTracks');
    tracks.innerHTML = '';
    for (let t = 0; t < 6; t++) {
      const b = document.createElement('button');
      b.className = `track-toggle${a.tracks & (1 << t) ? ' on' : ''}`;
      b.textContent = String(t + 1);
      b.title = `Send to track ${t + 1}`;
      b.addEventListener('click', () => {
        a.tracks ^= 1 << t;
        b.classList.toggle('on', Boolean(a.tracks & (1 << t)));
        syncMediaStrip(item);
        changed({ props: false, lists: false });
      });
      tracks.appendChild(b);
    }
  } else {
    setValue('pInterval', item.source.interval ?? 5);
    P('pShuffle').checked = Boolean(item.source.shuffle);
  }
}

P('pFilesAdd').addEventListener('click', async () => {
  const item = selectedItem();
  if (!item) return;
  const slideshow = itemKind(item) === 'slideshow';
  const picked = await window.studio.pickFiles(slideshow ? 'image' : 'media', true);
  if (!picked.length) return;
  const before = itemFiles(item);
  if (!before.length) item.pendingFit = 'auto';
  setItemFiles(item, [...before, ...picked]);
});
P('pLoop').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  item.source = { ...item.source, looping: P('pLoop').checked };
  changed({ props: false });
});
P('pRestart').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  item.source = { ...item.source, restartOnShow: P('pRestart').checked };
  changed({ props: false });
});
onProp('pInterval', (item, v) => v >= 0.5 && (item.source = { ...item.source, interval: v }));
P('pShuffle').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  item.source = { ...item.source, shuffle: P('pShuffle').checked };
  changed({ props: false });
});
P('pAudioVol').addEventListener('input', () => {
  const item = selectedItem();
  if (!item) return;
  itemAudio(item).volumeDb = Number(P('pAudioVol').value);
  P('pAudioDb').textContent = fmtDb(item.audio.volumeDb);
  syncMediaStrip(item);
  changed({ props: false, lists: false });
});
P('pAudioVol').addEventListener('dblclick', () => {
  const item = selectedItem();
  if (!item) return;
  itemAudio(item).volumeDb = 0;
  syncMediaStrip(item);
  changed({ lists: false });
});
P('pAudioMute').addEventListener('click', () => {
  const item = selectedItem();
  if (!item) return;
  const a = itemAudio(item);
  a.muted = !a.muted;
  syncMediaStrip(item);
  changed({ lists: false });
});

// --- Bundles, nested scenes, moving sources between them ----------------------

function renderBundleProps(item) {
  const bundle = bundleOf(item);
  const users = bundle ? scenesUsingBundle(bundle.id) : [];
  P('pBundleInfo').textContent = !bundle
    ? 'This bundle no longer exists.'
    : `${bundle.items.length} source${bundle.items.length === 1 ? '' : 's'} · used in ${users.map((u) => u.name).join(', ')}. ` +
      'Expand it in the Sources list to edit what’s inside right here; every scene using it updates at once, and you never leave this scene.';
  P('pBundleUnique').disabled = users.length < 2;
  P('pBundleLayout').value = bundle?.layout === 'perScene' ? 'perScene' : 'shared';
  P('pBundleLayout').disabled = !bundle;
}

P('pBundleLayout').addEventListener('change', () => {
  const bundle = bundleOf(selectedItem());
  if (!bundle) return;
  if (P('pBundleLayout').value === 'perScene') {
    bundle.layout = 'perScene';
  } else {
    const placed = allItems().some((h) => h.source.type === 'bundle' && h.source.bundleId === bundle.id && h.overrides && Object.keys(h.overrides).length);
    if (placed && !confirm(`Put every source in “${bundle.name}” back in the same spot in all scenes? Each scene's own placement is forgotten.`)) {
      P('pBundleLayout').value = 'perScene';
      return;
    }
    delete bundle.layout;
    dropOverrides(null, bundle.id);
  }
  changed();
});

P('pBundleAdd').addEventListener('click', (e) => {
  e.stopPropagation();
  const item = selectedItem();
  if (item) state.expanded.add(item.id);
  renderSourceMenuExtras();
  els.sourceMenu.hidden = false;
});
P('pBundleUnique').addEventListener('click', () => {
  const item = selectedItem();
  const bundle = bundleOf(item);
  if (!bundle) return;
  // The copy keeps what this scene shows, so each source stays where it is here.
  const copy = {
    id: `bundle-${uid()}`,
    name: `${bundle.name} (${currentScene().name})`,
    items: bundle.items.map((i) => {
      const view = viewOf(item, i);
      return { ...structuredClone(i), id: uid(), transform: { ...view.transform }, visible: view.visible };
    }),
  };
  delete item.overrides;
  bundles().push(copy);
  item.source = { ...item.source, bundleId: copy.id };
  item.name = copy.name;
  changed();
});

function renderSceneRefProps(item) {
  const sel = P('pSceneRef');
  sel.innerHTML = '';
  for (const sc of state.collection.scenes) {
    if (sc.id === currentScene().id) continue;
    const opt = document.createElement('option');
    opt.value = sc.id;
    opt.textContent = sc.name;
    sel.appendChild(opt);
  }
  sel.value = item.source.sceneId;
}
P('pSceneRef').addEventListener('change', () => {
  const item = selectedItem();
  if (!item || item.source.type !== 'scene') return;
  const scene = state.collection.scenes.find((sc) => sc.id === P('pSceneRef').value);
  item.source = { ...item.source, sceneId: P('pSceneRef').value };
  if (scene) item.name = scene.name;
  changed();
});

/** "Belongs to": move a source between this scene and the bundles placed in it. */
function renderMoveTo(item, layer) {
  const field = els.propsBody.querySelector('[data-move]');
  const options = sceneBundles();
  field.hidden = layer || !options.length;
  if (field.hidden) return;
  const sel = P('pMoveTo');
  sel.innerHTML = '';
  const own = document.createElement('option');
  own.value = '';
  own.textContent = `This scene only (${currentScene().name})`;
  sel.appendChild(own);
  for (const b of options) {
    const opt = document.createElement('option');
    opt.value = b.id;
    opt.textContent = `Bundle: ${b.name} (shared)`;
    sel.appendChild(opt);
  }
  sel.value = bundles().find((b) => b.items.includes(raw(item)))?.id || '';
}
P('pMoveTo').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  const from = containerOf(item);
  const plain = raw(item);
  from.splice(from.indexOf(plain), 1);
  const target = bundleById(P('pMoveTo').value);
  if (target) {
    target.items.push(plain);
    const holder = currentScene().items.find((i) => i.source.bundleId === target.id);
    if (holder) state.expanded.add(holder.id);
  } else currentScene().items.push(plain);
  changed();
});

// --- Browser -------------------------------------------------------------------

function renderBrowserProps(item) {
  const src = item.source;
  setValue('pUrl', src.url || '');
  setValue('pPageW', src.width || 800);
  setValue('pPageH', src.height || 600);
  setValue('pCss', src.css || '');
  P('pRefreshShown').checked = Boolean(src.refreshWhenShown);
  P('pShutdownHidden').checked = Boolean(src.shutdownWhenHidden);
  P('pPageMuted').checked = Boolean(src.muted);
}

function browserProp(id, fn, event = 'change') {
  P(id).addEventListener(event, () => {
    const item = selectedItem();
    if (!item || item.source.type !== 'browser') return;
    const patch = fn(P(id));
    if (!patch) return;
    // A new page size changes the source's natural size; keep it at 100% on the canvas.
    item.source = { ...item.source, ...patch };
    changed({ props: false, lists: false });
  });
}
browserProp('pUrl', (el) => ({ url: el.value.trim() }));
browserProp('pPageW', (el) => (Number(el.value) >= 1 ? { width: Math.round(Number(el.value)) } : null));
browserProp('pPageH', (el) => (Number(el.value) >= 1 ? { height: Math.round(Number(el.value)) } : null));
browserProp('pCss', (el) => ({ css: el.value }));
browserProp('pRefreshShown', (el) => ({ refreshWhenShown: el.checked }));
browserProp('pShutdownHidden', (el) => ({ shutdownWhenHidden: el.checked }));
browserProp('pPageMuted', (el) => ({ muted: el.checked }));
// ---------------------------------------------------------------------------
// Widgets: countdown, stopwatch / stream uptime, clock, counter. Each one is drawn by a built-in
// page (app/widgets) through the browser-source pipeline. Timer state is kept as absolute times
// in the scene file, so a timer keeps the right time across scene switches and restarts.
// ---------------------------------------------------------------------------

const WF = window.WidgetFormat;

const WIDGET_LOOKS = {
  clean: { bold: true, color: '#ffffffff', outline: 0, shadow: true, shadowColor: '#000000aa', glow: false, background: '', radius: 0 },
  outline: { bold: true, color: '#ffffffff', outline: 4, outlineColor: '#000000ff', shadow: false, glow: false, background: '', radius: 0 },
  pill: { bold: true, color: '#ffffffff', outline: 0, shadow: false, glow: false, background: '#101018cc', radius: 999 },
  neon: { bold: true, color: '#c9fbffff', outline: 0, shadow: false, glow: true, glowColor: '#2ad8ffff', background: '', radius: 0 },
  card: { bold: true, color: '#14141cff', outline: 0, shadow: true, shadowColor: '#00000066', glow: false, background: '#ffffffee', radius: 18 },
  giveaway: { bold: true, color: '#ffffffff', glowColor: '#8b7cffff', background: '#12121cff', radius: 28 },
};

const WIDGET_TEMPLATES = {
  starting: { name: 'Starting soon', widget: 'countdown', text: 'Starting in {time}', doneText: 'Starting now!', duration: 300, look: 'clean', autoStart: true, finalEffect: true },
  brb: { name: 'Be right back', widget: 'countdown', text: 'Back in {time}', doneText: 'Back any second…', duration: 600, look: 'pill', autoStart: true, finalEffect: true },
  countdown: { name: 'Countdown', widget: 'countdown', text: '{time}', doneText: '', duration: 60, look: 'outline' },
  uptime: { name: 'Stream uptime', widget: 'stopwatch', text: 'LIVE {time}', autoLive: true, look: 'pill', size: 56, width: 600, height: 120 },
  stopwatch: { name: 'Stopwatch', widget: 'stopwatch', text: '{time}', look: 'outline' },
  clock: { name: 'Clock', widget: 'clock', text: '{time}', hour12: true, seconds: false, look: 'clean', size: 64, width: 600, height: 120 },
  deaths: { name: 'Death counter', widget: 'counter', text: 'Deaths: {count}', look: 'outline', size: 64, width: 700, height: 120 },
  counter: { name: 'Counter', widget: 'counter', text: 'Count: {count}', look: 'outline', size: 64, width: 700, height: 120 },
  giveaway: { name: 'Giveaway', widget: 'giveaway', text: 'GIVEAWAY', look: 'giveaway', width: 1280, height: 720 },
  // Community (0.17): fed live from your Twitch chat and events
  chatbox: { name: 'Chat box', widget: 'chatbox', text: '', look: 'clean', size: 28, width: 640, height: 900, style: { shadow: true, bold: false } },
  alerts: { name: 'Alerts', widget: 'alerts', text: '', look: 'clean', size: 60, width: 1200, height: 640, style: { shadow: true, bold: true, glowColor: '#9146ffff' } },
  goal: { name: 'Goal bar', widget: 'goal', text: 'Follower goal', look: 'clean', size: 34, width: 900, height: 130, style: { shadow: true, bold: true, glowColor: '#9146ffff' } },
  subathon: { name: 'Subathon timer', widget: 'subathon', text: 'SUBATHON', doneText: 'Subathon over!', look: 'clean', size: 110, width: 820, height: 260, style: { shadow: true, bold: true, glowColor: '#ffd166ff' } },
};
const COMMUNITY_KINDS = new Set(['chatbox', 'alerts', 'goal', 'subathon', 'strata-subathon']);

const WIDGET_TOKENS = {
  countdown: '{time} is the time left.',
  stopwatch: '{time} is the time so far.',
  clock: '{time} is the time, {date} the date, {weekday} the day.',
  counter: '{count} is the count.',
  giveaway: '{count} is the number of entries.',
  goal: 'The title shows above the bar.',
  subathon: 'Shown under the time while it runs.',
};

/** A fresh widget source from a built-in template (or one of yours). */
function newWidgetSource(tpl) {
  const look = WIDGET_LOOKS[tpl.look] || {};
  return {
    type: 'widget',
    id: `page-${uid()}`,
    widget: tpl.widget,
    text: tpl.text ?? '{time}',
    doneText: tpl.doneText ?? '',
    width: tpl.width ?? 1000,
    height: tpl.height ?? 180,
    mode: 'duration',
    duration: tpl.duration ?? 300,
    until: '19:00',
    format: 'auto',
    onEnd: '',
    hour12: tpl.hour12 ?? true,
    seconds: tpl.seconds ?? false,
    autoLive: tpl.autoLive ?? false,
    autoStart: tpl.autoStart ?? false,
    finalEffect: tpl.finalEffect ?? false,
    onEndTransition: '',
    count: 0,
    step: 1,
    endsAt: null,
    remaining: null,
    startedAt: null,
    elapsed: 0,
    fired: false,
    hotkeys: { main: '', alt: '', reset: '' },
    // Giveaway
    keyword: '!enter',
    channel: state.collection?.twitchChannel || '',
    subsOnly: false,
    excludePast: true,
    phase: 'idle',
    entrants: [],
    winner: '',
    drawAt: null,
    drawMs: 6000,
    pastWinners: [],
    // Community overlays
    goalType: 'followers',
    target: 100,
    maxMessages: 30,
    fadeAfter: 0,
    from: 'bottom',
    bubbles: false,
    hideBots: true,
    bots: 'nightbot, streamelements, streamlabs, moobot, fossabot, wizebot, sery_bot, kofistreambot, soundalerts, botrixoficial',
    hideCommands: false,
    platform: 'all',
    platformMarks: true,
    effect: 'none',
    crawlTilt: 30,
    fadeDepth: 45,
    floatSeconds: 9,
    smooth: false,
    showEvents: true,
    showBadges: true,
    cosmetics: true,
    pronouns: true,
    animated: true,
    use7tv: true,
    useBttv: true,
    useFfz: true,
    animation: 'pop',
    showMessage: true,
    style: { font: '', size: tpl.size ?? 96, italic: false, align: 'center', outlineColor: '#000000ff', shadowColor: '#000000aa', glowColor: '#2ad8ffff', ...look, ...(tpl.style || {}) },
  };
}

/** Settings only (no running timer or page id), for templates. */
function widgetTemplateOf(src) {
  const { id, endsAt, remaining, startedAt, elapsed, fired, ...rest } = structuredClone(src);
  // A template starts fresh: count at 0 and no hotkeys (those belong to the widget they're set on).
  return { ...rest, count: 0, hotkeys: { main: '', alt: '', reset: '' }, phase: 'idle', entrants: [], winner: '', drawAt: null, pastWinners: [] };
}

/** What the engine and the page get: a browser source pointing at the built-in widget page. */
function engineSource(src) {
  if (src.type !== 'widget') return src;
  return { type: 'browser', id: src.id, url: COMMUNITY_KINDS.has(src.widget) ? 'metrr-community:' : 'metrr-widget:', width: src.width, height: src.height, css: '', muted: true, widget: src };
}

/** Every widget source, once each (a widget in a bundle is one source however many scenes show it). */
function allWidgetItems() {
  const seen = new Set();
  return allItems().filter((i) => i.source.type === 'widget' && !seen.has(i.source.id) && seen.add(i.source.id));
}

// --- Actions (buttons, right-click, hotkeys) -------------------------------------

function widgetAction(item, action) {
  const src = item.source;
  const now = Date.now();
  let patch = null;
  if (src.widget === 'countdown') {
    const runningNow = src.endsAt && src.endsAt > now;
    if (action === 'main') {
      if (runningNow) patch = { endsAt: null, remaining: src.endsAt - now };
      else if (src.mode === 'until') patch = { endsAt: WF.nextTimeOfDay(src.until, now), remaining: null, fired: false };
      else {
        let left = typeof src.remaining === 'number' ? src.remaining : src.duration * 1000;
        if (left <= 0) left = src.duration * 1000;
        patch = { endsAt: now + left, remaining: null, fired: false };
      }
    } else if (action === 'reset') {
      patch = src.mode === 'until' && runningNow
        ? { endsAt: WF.nextTimeOfDay(src.until, now), remaining: null, fired: false }
        : { endsAt: null, remaining: null, fired: false };
    }
  } else if (src.widget === 'stopwatch') {
    if (action === 'main') patch = src.startedAt ? { startedAt: null, elapsed: WF.stopwatchElapsed(src, now) } : { startedAt: now };
    else if (action === 'reset') patch = { elapsed: 0, startedAt: src.startedAt ? now : null };
  } else if (src.widget === 'giveaway') {
    if (action === 'main') patch = giveawayDraw(src);
    else if (action === 'alt') patch = { phase: src.phase === 'open' ? 'closed' : 'open', ...(src.phase === 'open' ? {} : { winner: '', drawAt: null }) };
    else if (action === 'reset') patch = { phase: 'idle', entrants: [], winner: '', drawAt: null };
  } else if (src.widget === 'counter') {
    const step = Math.max(1, Number(src.step) || 1);
    if (action === 'main') patch = { count: (src.count || 0) + step };
    else if (action === 'alt') patch = { count: (src.count || 0) - step };
    else if (action === 'reset') patch = { count: 0 };
  }
  if (!patch) return;
  item.source = { ...src, ...patch };
  changed({ lists: false });
}

/** Pick a winner fairly (crypto random) and start the reel. */
function giveawayDraw(src) {
  const pool = src.entrants.filter((e) => !(src.excludePast && (src.pastWinners || []).includes(e.name)));
  if (!pool.length) {
    showMessage(src.entrants.length ? 'Everyone left has already won. Untick “Past winners can’t win again” or add entries.' : 'No entries yet.', 'error');
    return null;
  }
  const r = new Uint32Array(1);
  crypto.getRandomValues(r);
  const winner = pool[r[0] % pool.length].name;
  return { phase: 'closed', winner, drawAt: Date.now() + 200, pastWinners: [...(src.pastWinners || []), winner] };
}

function widgetMenuEntries(item) {
  const src = item.source;
  if (src.type !== 'widget') return [];
  if (src.widget === 'giveaway') {
    return [
      '-',
      { label: src.phase === 'open' ? 'Close entries' : 'Open entries', action: () => widgetAction(item, 'alt') },
      { label: src.winner ? 'Draw again' : 'Draw winner', action: () => widgetAction(item, 'main') },
      { label: 'Reset giveaway', action: () => widgetAction(item, 'reset') },
    ];
  }
  const running = WF.running(src);
  if (src.widget === 'counter') {
    return ['-', { label: `+${src.step || 1}`, action: () => widgetAction(item, 'main') }, { label: `−${src.step || 1}`, action: () => widgetAction(item, 'alt') }, { label: 'Reset count', action: () => widgetAction(item, 'reset') }];
  }
  if (src.widget === 'clock') return [];
  return ['-', { label: running ? 'Pause' : 'Start', action: () => widgetAction(item, 'main') }, { label: 'Reset', action: () => widgetAction(item, 'reset') }];
}

// --- Hotkeys --------------------------------------------------------------------------

let hotkeyKey = '';
function syncHotkeys() {
  const list = [];
  for (const item of allWidgetItems()) {
    for (const [action, accel] of Object.entries(item.source.hotkeys || {})) {
      if (accel) list.push({ accel, id: `${item.source.id}|${action}` });
    }
  }
  for (const pad of soundPads()) if (pad.hotkey) list.push({ accel: pad.hotkey, id: `pad|${pad.id}` });
  if (state.collection.soundboard?.stopKey) list.push({ accel: state.collection.soundboard.stopKey, id: 'pad|*stop' });
  if (state.settings?.replay?.hotkey) list.push({ accel: state.settings.replay.hotkey, id: 'app|replay' });
  const key = JSON.stringify(list);
  if (key === hotkeyKey) return;
  hotkeyKey = key;
  window.studio.setHotkeys(list).then((res) => {
    const failed = Array.isArray(res) ? res : res?.failed || [];
    // Typing keys (Shift+S…) only work while Metrr is in front; see isTypingKey.
    state.localHotkeys = list.filter((h) => (res?.local || []).includes(h.accel));
    const newlyLocal = state.localHotkeys.map((h) => h.accel).filter((a) => !warnedLocal.has(a));
    if (newlyLocal.length) {
      newlyLocal.forEach((a) => warnedLocal.add(a));
      showMessage(`${[...new Set(newlyLocal)].map(keyLabel).join(', ')} is a typing key, so it only works while Metrr is in front (otherwise you couldn't type it anywhere). Set a new key with Ctrl or Alt, or F13–F24.`, 'error');
    }
    state.failedHotkeys = new Set(failed || []);
    if (!$('soundboard').hidden) renderSoundboard();
    if (failed?.length) showMessage(`${failed.join(', ')} ${failed.length === 1 ? 'is' : 'are'} already used by another app. Pick a different key.`, 'error');
    if (selectedItem()?.source.type === 'widget') renderWidgetHotkeys(selectedItem());
  });
}

const warnedLocal = new Set();

/** Same rule as main.js: a key you type with, alone or with only Shift. */
function isTypingKey(accel) {
  const parts = String(accel || '').split('+');
  const key = parts.pop();
  if (parts.some((m) => m !== 'Shift')) return false;
  return /^([A-Za-z0-9]|Space|Enter|Tab|Backspace|[-=\[\];',./\\`])$/.test(key);
}

/** Told when someone picks a typing key as a hotkey: it's refused. */
const TYPING_KEY_NOTE = (accel) =>
  `${keyLabel(accel)} types a character in every app, so Metrr won't take it over. Add Ctrl or Alt (like Ctrl+Shift+S), or use F13–F24 or a Stream Deck key.`;

// Typing-key hotkeys from before this rule: they still work while Metrr's window is in front.
document.addEventListener('keydown', (e) => {
  if (!state.localHotkeys?.length || padListening) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  const accel = accelFromEvent(e);
  const ids = state.localHotkeys.filter((h) => h.accel === accel).map((h) => h.id);
  if (ids.length) {
    e.preventDefault();
    runHotkeys(ids);
  }
});

window.studio.onHotkey((ids) => runHotkeys(ids));

function runHotkeys(ids) {
  for (const id of ids) {
    if (id === 'app|replay') {
      if (typeof saveReplay === 'function') saveReplay('hotkey').catch(() => {});
      continue;
    }
    const [pageId, action] = id.split('|');
    if (pageId === 'pad') {
      if (action === '*stop') {
        stopAllSounds();
        continue;
      }
      const pad = soundPads().find((p) => p.id === action);
      if (pad) playPad(pad);
      continue;
    }
    const item = allWidgetItems().find((i) => i.source.id === pageId);
    if (item) widgetAction(item, action);
  }
}

/** KeyboardEvent → Electron accelerator ("Ctrl+Shift+D", "num1", "F5"); null for a lone modifier. */
function accelFromEvent(e) {
  const code = e.code;
  if (/^(Control|Shift|Alt|Meta|OS)(Left|Right)?$/.test(code) || ['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return null;
  let key = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^Numpad\d$/.test(code)) key = `num${code.slice(6)}`;
  else if (/^F\d{1,2}$/.test(code)) key = code;
  else {
    key = {
      NumpadAdd: 'numadd', NumpadSubtract: 'numsub', NumpadMultiply: 'nummult', NumpadDivide: 'numdiv', NumpadDecimal: 'numdec',
      ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Space: 'Space', Tab: 'Tab',
      Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Delete: 'Delete',
      Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Backquote: '`',
      Pause: 'Pause', ScrollLock: 'Scrolllock', NumpadEnter: 'Enter', Enter: 'Enter',
    }[code] || null;
  }
  if (!key) return null;
  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Super');
  return [...mods, key].join('+');
}

const HOTKEY_FIELDS = { pWKeyMain: 'main', pWKeyAlt: 'alt', pWKeyReset: 'reset' };
for (const [id, action] of Object.entries(HOTKEY_FIELDS)) {
  const el = P(id);
  el.addEventListener('focus', () => {
    el.classList.add('recording');
    el.value = 'Press keys… (Backspace clears)';
  });
  el.addEventListener('blur', () => {
    el.classList.remove('recording');
    const item = selectedItem();
    if (item?.source.type === 'widget') renderWidgetHotkeys(item);
  });
  el.addEventListener('keydown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const item = selectedItem();
    if (!item || item.source.type !== 'widget') return;
    if (e.key === 'Escape') return el.blur();
    const accel = e.key === 'Backspace' || e.key === 'Delete' ? '' : accelFromEvent(e);
    if (accel === null) return;
    if (isTypingKey(accel)) {
      showMessage(TYPING_KEY_NOTE(accel), 'error');
      return;
    }
    item.source = { ...item.source, hotkeys: { ...item.source.hotkeys, [action]: accel } };
    el.blur();
    changed({ lists: false });
  });
}

function renderWidgetHotkeys(item) {
  const keys = item.source.hotkeys || {};
  for (const [id, action] of Object.entries(HOTKEY_FIELDS)) {
    const el = P(id);
    if (document.activeElement === el) continue;
    el.value = keys[action] || '';
    el.classList.toggle('failed', Boolean(keys[action] && state.failedHotkeys?.has(keys[action])));
    el.title = el.classList.contains('failed') ? 'Another app already uses this key' : 'Click, then press the keys. Backspace clears.';
  }
  const w = item.source.widget;
  P('pWKeyMainLabel').textContent = w === 'counter' ? '+' : w === 'giveaway' ? 'Draw winner' : 'Start / pause';
  P('pWKeyAltLabel').textContent = w === 'giveaway' ? 'Open / close entries' : '−';
}

// --- Properties ------------------------------------------------------------------------

function renderWidgetProps(item) {
  const src = item.source;
  for (const el of els.propsBody.querySelectorAll('[data-for="widget"][data-w], [data-for="widget"] [data-w]')) {
    el.hidden = !el.dataset.w.split(' ').includes(src.widget);
  }
  for (const el of els.propsBody.querySelectorAll('[data-for="widget"][data-mode]')) {
    if (!el.hidden) el.hidden = el.dataset.mode !== (src.mode || 'duration');
  }
  P('pWReset').hidden = src.widget === 'clock';
  for (const el of els.propsBody.querySelectorAll('[data-for="widget"][data-wx]')) {
    if (el.dataset.wx.split(' ').includes(src.widget)) el.hidden = true;
  }
  P('pWTextLabel').textContent = src.widget === 'giveaway' ? 'Title' : 'Text';
  if (src.widget === 'giveaway') renderGiveawayProps(src);
  if (COMMUNITY_KINDS.has(src.widget) && typeof renderCommunityProps === 'function') renderCommunityProps(item);
  setValue('pWText', src.text ?? '');
  P('pWTokens').textContent = `${WIDGET_TOKENS[src.widget] || ''} Type them into the text, e.g. “${WIDGET_TEMPLATES[{ countdown: 'starting', stopwatch: 'uptime', clock: 'clock', counter: 'deaths' }[src.widget]]?.text || ''}”.`;
  P('pWMode').value = src.mode || 'duration';
  setValue('pWDuration', WF.duration((src.duration || 0) * 1000, 'auto'));
  setValue('pWUntil', src.until || '19:00');
  P('pWFormat').value = src.format || 'auto';
  setValue('pWDoneText', src.doneText || '');
  const onEnd = P('pWOnEnd');
  onEnd.innerHTML = '<option value="">Stay on this scene</option>';
  for (const sc of state.collection.scenes) {
    const opt = document.createElement('option');
    opt.value = sc.id;
    opt.textContent = sc.name;
    onEnd.appendChild(opt);
  }
  onEnd.value = state.collection.scenes.some((sc) => sc.id === src.onEnd) ? src.onEnd : '';
  P('pWOnEndTransition').value = src.onEndTransition || '';
  P('pWOnEndTransition').disabled = !src.onEnd;
  P('pWAutoStart').checked = Boolean(src.autoStart);
  P('pWFinalEffect').checked = Boolean(src.finalEffect);
  P('pWHour12').checked = src.hour12 !== false;
  P('pWSeconds').checked = Boolean(src.seconds);
  P('pWAutoLive').checked = Boolean(src.autoLive);
  setValue('pWCount', src.count ?? 0);
  setValue('pWStep', src.step ?? 1);
  renderWidgetHotkeys(item);

  const st = src.style || {};
  const sel = P('pWFont');
  const fonts = state.fonts || [];
  if (sel.dataset.count !== String(fonts.length) || sel.dataset.current !== (st.font || '')) {
    sel.innerHTML = '<option value="">Default (system)</option>';
    for (const f of st.font && !fonts.includes(st.font) ? [st.font, ...fonts] : fonts) {
      const opt = document.createElement('option');
      opt.value = f;
      opt.textContent = fonts.includes(f) ? f : `${f} (not installed)`;
      sel.appendChild(opt);
    }
    sel.dataset.count = String(fonts.length);
    sel.dataset.current = st.font || '';
  }
  sel.value = st.font || '';
  if (!state.fonts) window.studio.listFonts().then((f) => {
    state.fonts = f;
    if (selectedItem()?.source.type === 'widget') renderProps();
  });
  setValue('pWSize', st.size ?? 96);
  P('pWBold').classList.toggle('on', Boolean(st.bold));
  P('pWItalic').classList.toggle('on', Boolean(st.italic));
  setValue('pWColor', hex6(st.color, 'ffffff'));
  setValue('pWOutline', st.outline ?? 0);
  setValue('pWOutlineColor', hex6(st.outlineColor, '000000'));
  P('pWShadowOn').checked = Boolean(st.shadow);
  setValue('pWShadowColor', hex6(st.shadowColor, '000000'));
  P('pWGlowOn').checked = Boolean(st.glow);
  setValue('pWGlowColor', hex6(st.glowColor, '2ad8ff'));
  P('pWBgOn').checked = Boolean(st.background);
  setValue('pWBg', hex6(st.background, '101018'));
  setValue('pWBgAlpha', Math.round((parseInt(alphaOf(st.background || '#101018cc'), 16) / 255) * 100));
  setValue('pWRadius', st.radius ?? 0);
  P('pWAlign').value = st.align || 'center';
  setValue('pWWidth', src.width);
  setValue('pWHeight', src.height);
  renderWidgetNow();
}

/** The live readout and the Start/Pause label in the properties panel. */
function renderWidgetNow() {
  const item = selectedItem();
  if (!item || item.source.type !== 'widget') return;
  const src = item.source;
  const { text } = WF.render(src);
  const running = WF.running(src);
  P('pWNow').textContent = text || '(empty)';
  P('pWNow').classList.toggle('running', running);
  P('pWStart').textContent = running ? 'Pause' : src.widget === 'countdown' && (src.remaining > 0 || src.endsAt) ? 'Resume' : src.widget === 'stopwatch' && src.elapsed > 0 ? 'Resume' : 'Start';
}

function widgetProp(id, fn, event = 'change') {
  P(id).addEventListener(event, () => {
    const item = selectedItem();
    if (!item || item.source.type !== 'widget') return;
    const patch = fn(P(id), item.source);
    if (!patch) return;
    item.source = { ...item.source, ...patch };
    changed({ props: false, lists: false });
    renderWidgetNow();
  });
}
const styleProp = (id, fn, event = 'input') => widgetProp(id, (el, src) => {
  const patch = fn(el, src.style || {});
  return patch && { style: { ...src.style, ...patch } };
}, event);

widgetProp('pWText', (el) => ({ text: el.value }), 'input');
widgetProp('pWDoneText', (el) => ({ doneText: el.value }), 'input');
widgetProp('pWMode', (el, src) => {
  const patch = { mode: el.value, endsAt: null, remaining: null, fired: false };
  // A countdown to a time of day starts right away.
  if (el.value === 'until') patch.endsAt = WF.nextTimeOfDay(src.until || '19:00');
  setTimeout(renderProps);
  return patch;
});
widgetProp('pWDuration', (el, src) => {
  const secs = WF.parseDuration(el.value);
  if (secs === null || secs <= 0) {
    el.value = WF.duration((src.duration || 0) * 1000);
    return null;
  }
  el.value = WF.duration(secs * 1000);
  // A new length applies straight away unless the timer is running.
  return WF.running(src) ? { duration: secs } : { duration: secs, remaining: null, endsAt: null, fired: false };
});
widgetProp('pWUntil', (el) => (el.value ? { until: el.value, endsAt: WF.nextTimeOfDay(el.value), remaining: null, fired: false } : null));
widgetProp('pWFormat', (el) => ({ format: el.value }));
widgetProp('pWOnEnd', (el) => {
  setTimeout(renderProps);
  return { onEnd: el.value };
});
widgetProp('pWOnEndTransition', (el) => ({ onEndTransition: el.value }));
widgetProp('pWAutoStart', (el) => ({ autoStart: el.checked }));
widgetProp('pWFinalEffect', (el) => ({ finalEffect: el.checked }));
widgetProp('pWHour12', (el) => ({ hour12: el.checked }));
widgetProp('pWSeconds', (el) => ({ seconds: el.checked }));
widgetProp('pWAutoLive', (el) => ({ autoLive: el.checked }));
widgetProp('pWCount', (el) => (Number.isFinite(Number(el.value)) ? { count: Math.round(Number(el.value)) } : null), 'input');
widgetProp('pWStep', (el) => (Number(el.value) >= 1 ? { step: Math.round(Number(el.value)) } : null), 'input');
widgetProp('pWWidth', (el) => (Number(el.value) >= 16 ? { width: Math.round(Number(el.value)) } : null));
widgetProp('pWHeight', (el) => (Number(el.value) >= 16 ? { height: Math.round(Number(el.value)) } : null));
styleProp('pWFont', (el) => ({ font: el.value }), 'change');
styleProp('pWSize', (el) => (Number(el.value) >= 4 ? { size: Number(el.value) } : null));
styleProp('pWColor', (el, st) => ({ color: el.value + alphaOf(st.color || '#ffffffff') }));
styleProp('pWOutline', (el) => (Number(el.value) >= 0 ? { outline: Number(el.value) } : null));
styleProp('pWOutlineColor', (el) => ({ outlineColor: `${el.value}ff` }));
styleProp('pWShadowOn', (el) => ({ shadow: el.checked }), 'change');
styleProp('pWShadowColor', (el, st) => ({ shadowColor: el.value + alphaOf(st.shadowColor || '#000000aa') }));
styleProp('pWGlowOn', (el) => ({ glow: el.checked }), 'change');
styleProp('pWGlowColor', (el) => ({ glowColor: `${el.value}ff` }));
const bgValue = () => `${P('pWBg').value}${Math.round((Math.max(0, Math.min(100, Number(P('pWBgAlpha').value) || 0)) / 100) * 255).toString(16).padStart(2, '0')}`;
styleProp('pWBgOn', (el) => ({ background: el.checked ? bgValue() : '' }), 'change');
styleProp('pWBg', () => (P('pWBgOn').checked ? { background: bgValue() } : null));
styleProp('pWBgAlpha', () => (P('pWBgOn').checked ? { background: bgValue() } : null));
styleProp('pWRadius', (el) => (Number(el.value) >= 0 ? { radius: Number(el.value) } : null));
styleProp('pWAlign', (el) => ({ align: el.value }), 'change');
for (const [id, key] of [['pWBold', 'bold'], ['pWItalic', 'italic']]) {
  P(id).addEventListener('click', () => {
    const item = selectedItem();
    if (!item || item.source.type !== 'widget') return;
    item.source = { ...item.source, style: { ...item.source.style, [key]: !item.source.style?.[key] } };
    changed({ lists: false });
  });
}
P('pWLook').addEventListener('change', () => {
  const item = selectedItem();
  const look = WIDGET_LOOKS[P('pWLook').value];
  P('pWLook').value = '';
  if (!item || item.source.type !== 'widget' || !look) return;
  item.source = { ...item.source, style: { ...item.source.style, ...look } };
  changed({ lists: false });
});
P('pWStart').addEventListener('click', () => selectedItem() && widgetAction(selectedItem(), 'main'));
P('pWPlus').addEventListener('click', () => selectedItem() && widgetAction(selectedItem(), 'main'));
P('pWMinus').addEventListener('click', () => selectedItem() && widgetAction(selectedItem(), 'alt'));
P('pWReset').addEventListener('click', () => selectedItem() && widgetAction(selectedItem(), 'reset'));
P('pWSaveTpl').addEventListener('click', () => {
  const item = selectedItem();
  if (!item || item.source.type !== 'widget') return;
  const input = P('pWTplName');
  input.hidden = false;
  input.value = item.name;
  input.focus();
  input.select();
});
P('pWTplName').addEventListener('keydown', (e) => {
  const input = P('pWTplName');
  e.stopPropagation();
  if (e.key === 'Escape') return input.blur();
  if (e.key !== 'Enter') return;
  const item = selectedItem();
  const name = input.value.trim();
  if (!item || item.source.type !== 'widget' || !name) return;
  (state.collection.widgetTemplates ||= []).push({ id: `tpl-${uid()}`, name, source: widgetTemplateOf(item.source) });
  input.blur();
  showMessage(`Saved “${name}”. It's in the Add menu under Widgets.`);
  saveSoon();
});
P('pWTplName').addEventListener('blur', () => (P('pWTplName').hidden = true));

// --- Giveaway: properties, chat entries --------------------------------------------------------

state.chatStatus = { state: 'off', channel: '' };

function renderGiveawayProps(src) {
  if (document.activeElement !== P('pGChannel')) P('pGChannel').value = src.channel || '';
  if (document.activeElement !== P('pGKeyword')) P('pGKeyword').value = src.keyword || '!enter';
  P('pGDrawSecs').value = String(Math.round((src.drawMs || 6000) / 1000));
  P('pGSubsOnly').checked = Boolean(src.subsOnly);
  P('pGExclude').checked = src.excludePast !== false;
  P('pGOpen').textContent = src.phase === 'open' ? 'Close entries' : 'Open entries';
  P('pGOpen').classList.toggle('primary', src.phase !== 'open');
  P('pGDraw').textContent = src.winner ? 'Draw again' : 'Draw winner';
  P('pGDraw').disabled = !src.entrants.length;
  const cs = state.chatStatus;
  const chat = !src.channel
    ? 'Add your Twitch channel to take entries from chat (or add names below).'
    : src.phase !== 'open'
      ? `Chat: entries from #${src.channel} are taken while entries are open.`
      : cs.channel !== src.channel.toLowerCase()
        ? 'Chat: connecting…'
        : { connected: `Chat: connected to #${cs.channel}. Viewers type ${src.keyword || '!enter'} to join.`, connecting: 'Chat: connecting…', reconnecting: 'Chat: reconnecting…', error: `Chat: ${cs.error || 'can’t connect'}`, off: 'Chat: off' }[cs.state] || '';
  P('pGStatus').textContent = `${src.winner ? `Winner: ${src.winner}. ` : ''}${chat}`;
  P('pGListLabel').textContent = `Entries (${src.entrants.length})`;
  const list = P('pGList');
  const key = JSON.stringify([src.entrants, src.pastWinners]);
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.innerHTML = '';
    for (const e of [...src.entrants].reverse()) {
      const chip = document.createElement('span');
      chip.className = `chip${e.sub ? ' sub' : ''}${(src.pastWinners || []).includes(e.name) ? ' won' : ''}`;
      chip.title = (src.pastWinners || []).includes(e.name) ? 'Has won before' : e.sub ? 'Subscriber' : '';
      chip.append(e.name);
      const x = document.createElement('button');
      x.textContent = '×';
      x.title = `Remove ${e.name}`;
      x.addEventListener('click', () => giveawayPatch({ entrants: selectedItem().source.entrants.filter((o) => o.name !== e.name) }));
      chip.appendChild(x);
      list.appendChild(chip);
    }
  }
  P('pGForget').hidden = !(src.pastWinners || []).length;
}

function giveawayPatch(patch) {
  const item = selectedItem();
  if (!item || item.source.widget !== 'giveaway' || !patch) return;
  item.source = { ...item.source, ...patch };
  changed({ lists: false });
}

/** Add names, skipping ones already in. */
function addEntrants(src, people) {
  const have = new Set(src.entrants.map((e) => e.name.toLowerCase()));
  const add = people.filter((p) => p.name && !have.has(p.name.toLowerCase()) && have.add(p.name.toLowerCase()));
  return add.length ? { entrants: [...src.entrants, ...add] } : null;
}

widgetProp('pGChannel', (el) => {
  // Accepts "jeremy", "#jeremy", "twitch.tv/jeremy" or a full link.
  const channel = el.value
    .trim()
    .replace(/^#/, '')
    .replace(/^(https?:\/\/)?(www\.|m\.)?twitch\.tv\//i, '')
    .split(/[/?#\s]/)[0]
    .toLowerCase();
  el.value = channel;
  state.collection.twitchChannel = channel;
  return { channel };
});
widgetProp('pGKeyword', (el) => ({ keyword: el.value.trim() || '!enter' }));
widgetProp('pGDrawSecs', (el) => (Number(el.value) >= 2 ? { drawMs: Math.min(30, Number(el.value)) * 1000 } : null));
widgetProp('pGSubsOnly', (el) => ({ subsOnly: el.checked }));
widgetProp('pGExclude', (el) => ({ excludePast: el.checked }));
P('pGOpen').addEventListener('click', () => selectedItem() && widgetAction(selectedItem(), 'alt'));
P('pGDraw').addEventListener('click', () => selectedItem() && widgetAction(selectedItem(), 'main'));
P('pGReset').addEventListener('click', () => {
  const item = selectedItem();
  if (!item) return;
  if (item.source.entrants.length && !confirm(`Clear all ${item.source.entrants.length} entries?`)) return;
  widgetAction(item, 'reset');
});
P('pGForget').addEventListener('click', () => giveawayPatch({ pastWinners: [] }));
P('pGAdd').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const item = selectedItem();
  if (!item) return;
  const names = P('pGAdd').value.split(/[,\n]/).map((n) => n.trim()).filter(Boolean);
  P('pGAdd').value = '';
  giveawayPatch(addEntrants(item.source, names.map((name) => ({ name }))));
});
P('pGAdd').addEventListener('paste', (e) => {
  const text = e.clipboardData?.getData('text') || '';
  if (!/[,\n]/.test(text)) return;
  e.preventDefault();
  const item = selectedItem();
  if (!item) return;
  giveawayPatch(addEntrants(item.source, text.split(/[,\n]/).map((n) => ({ name: n.trim() }))));
});

/** Read chat for whichever giveaway has entries open. */
let chatJoined = null;
function syncChat() {
  const open = allWidgetItems().find((i) => i.source.widget === 'giveaway' && i.source.phase === 'open' && i.source.channel);
  const want = open ? open.source.channel.toLowerCase() : '';
  if (want === chatJoined) return;
  chatJoined = want;
  window.studio.chatJoin(want);
}

const pendingEntries = new Map(); // giveaway page id -> people
window.studio.onChatMessage((m) => {
  for (const item of allWidgetItems()) {
    const src = item.source;
    if (src.widget !== 'giveaway' || src.phase !== 'open' || (src.channel || '').toLowerCase() !== m.channel) continue;
    const word = (m.text || '').trim().split(/\s+/)[0].toLowerCase();
    if (word !== (src.keyword || '!enter').toLowerCase()) continue;
    if (src.subsOnly && !(m.subscriber || m.mod || m.broadcaster)) continue;
    if (!pendingEntries.has(src.id)) pendingEntries.set(src.id, []);
    pendingEntries.get(src.id).push({ name: m.name, sub: Boolean(m.subscriber) });
  }
});
window.studio.onChatStatus((st) => {
  state.chatStatus = st;
  const item = selectedItem();
  if (item?.source.widget === 'giveaway') renderGiveawayProps(item.source);
});

/** Chat entries arrive in bursts; fold them in a few times a second. */
function flushChatEntries() {
  if (!pendingEntries.size) return false;
  let dirty = false;
  for (const item of allWidgetItems()) {
    const people = pendingEntries.get(item.source.id);
    if (!people) continue;
    const patch = addEntrants(item.source, people);
    if (patch) {
      item.source = { ...item.source, ...patch };
      dirty = true;
    }
  }
  pendingEntries.clear();
  return dirty;
}

/** Your saved templates, in the Add menu. */
function renderWidgetTemplateMenu() {
  const box = $('widgetTemplateMenu');
  box.innerHTML = '';
  for (const tpl of state.collection.widgetTemplates || []) {
    const row = document.createElement('div');
    row.className = 'menu-row';
    const btn = document.createElement('button');
    btn.dataset.add = `widgettpl:${tpl.id}`;
    btn.textContent = `★ ${tpl.name}`;
    const del = document.createElement('button');
    del.className = 'menu-del';
    del.title = 'Delete this template';
    del.textContent = '×';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!confirm(`Delete the template “${tpl.name}”? Widgets already added stay as they are.`)) return;
      state.collection.widgetTemplates = state.collection.widgetTemplates.filter((t) => t !== tpl);
      renderWidgetTemplateMenu();
      saveSoon();
    });
    row.append(btn, del);
    box.appendChild(row);
  }
}

/** Add a widget from a built-in template key or one of yours (`widgettpl:<id>`). */
function makeWidgetItem(kind) {
  if (kind.startsWith('widgettpl:')) {
    const tpl = (state.collection.widgetTemplates || []).find((t) => t.id === kind.slice(10));
    if (!tpl) return null;
    const source = { ...newWidgetSource({ widget: tpl.source.widget }), ...structuredClone(tpl.source), id: `page-${uid()}`, endsAt: null, remaining: null, startedAt: null, elapsed: 0, fired: false };
    return makeItem(tpl.name, source, { pendingFit: 'center' });
  }
  const tpl = WIDGET_TEMPLATES[kind.slice(7)];
  if (!tpl) return null;
  const source = newWidgetSource(tpl);
  // "Until a time of day" isn't the default; a countdown starts paused at its full length.
  return makeItem(tpl.name, source, { pendingFit: 'center' });
}

// --- Ticking: countdowns that switch scenes, uptime that follows the stream ---------------

let wasStreaming = false;
let lastProgramId = null;

/** Countdowns set to start over whenever their scene goes live. */
function autoStartCountdowns(now) {
  const program = programScene();
  if (!program) return false;
  if (lastProgramId === null) {
    lastProgramId = program.id; // not on launch: only when you switch to it
    return false;
  }
  if (program.id === lastProgramId) return false;
  lastProgramId = program.id;
  const live = new Set(
    flattenItems(program.items, '', 0, new Set([program.id]))
      .filter((i) => i.visible && i.source.type === 'widget')
      .map((i) => i.source.id),
  );
  let dirty = false;
  for (const item of allWidgetItems()) {
    const src = item.source;
    if (src.widget !== 'countdown' || !src.autoStart || !live.has(src.id)) continue;
    const endsAt = src.mode === 'until' ? WF.nextTimeOfDay(src.until, now) : now + (src.duration || 0) * 1000;
    item.source = { ...src, endsAt, remaining: null, fired: false };
    dirty = true;
  }
  return dirty;
}
function goToScene(sceneId, transitionKind = '') {
  if (!state.collection.scenes.some((sc) => sc.id === sceneId)) return;
  // A one-off transition for this switch only (the countdown's own pick).
  if (transitionKind) state.forceTransition = transitionKind;
  if (studioOn()) {
    if (programScene().id === sceneId) return;
    state.collection.programSceneId = sceneId;
    pushScene();
    saveSoon();
    renderLists();
    renderStudio();
  } else {
    if (currentScene().id === sceneId) return;
    state.collection.currentSceneId = sceneId;
    state.selectedId = null;
    changed();
  }
}

function widgetTick() {
  if (!state.ready || !state.collection) return;
  const now = Date.now();
  let dirty = false;
  const live = Boolean(state.streaming);
  if (autoStartCountdowns(now)) dirty = true;
  if (flushChatEntries()) dirty = true;
  for (const item of allWidgetItems()) {
    const src = item.source;
    if (src.widget === 'countdown' && src.endsAt && src.endsAt <= now && !src.fired) {
      // Only act on a countdown that just ran out (not one that ran out while Metrr was closed).
      const fresh = now - src.endsAt < 5000;
      item.source = { ...src, fired: true };
      dirty = true;
      // Let the burst at zero show for a moment before the scene changes.
      if (fresh && src.onEnd) setTimeout(() => goToScene(src.onEnd, src.onEndTransition || ''), src.finalEffect ? 900 : 0);
    }
    if (src.widget === 'stopwatch' && src.autoLive && live !== wasStreaming) {
      item.source = live ? { ...item.source, elapsed: 0, startedAt: now } : { ...item.source, elapsed: WF.stopwatchElapsed(item.source, now), startedAt: null };
      dirty = true;
    }
  }
  wasStreaming = live;
  if (dirty) changed({ lists: false });
  renderWidgetNow();
}
setInterval(widgetTick, 250);

P('pUrl').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') P('pUrl').dispatchEvent(new Event('change'));
});
P('pUrlBrowse').addEventListener('click', async () => {
  const item = selectedItem();
  if (!item) return;
  const [file] = await window.studio.pickFiles('html');
  if (!file) return;
  item.source = { ...item.source, url: file };
  if (item.name === 'Browser') item.name = baseName(file).replace(/\.html?$/i, '');
  changed();
});
P('pBrowserRefresh').addEventListener('click', () => {
  const item = selectedItem();
  if (item?.source.type === 'browser') window.studio.refreshBrowser(item.source.id);
});

// Interact: the page's frames are mirrored here; clicks and keys are forwarded to it.
const iCanvas = $('iCanvas');
const iCtx = iCanvas.getContext('2d');
let interactItem = null;

async function openInteract(item) {
  interactItem = item;
  $('iName').textContent = item.name;
  $('iWait').hidden = false;
  $('interactModal').hidden = false;
  iCanvas.width = item.source.width || 800;
  iCanvas.height = item.source.height || 600;
  await window.studio.interactBrowser(item.source.id);
  iCanvas.focus();
}

function closeInteract() {
  $('interactModal').hidden = true;
  interactItem = null;
  window.studio.interactBrowser(null);
}

window.studio.onBrowserFrame(async (frame) => {
  if (!interactItem || frame.id !== interactItem.source.id) return;
  const bitmap = await createImageBitmap(new Blob([frame.jpeg], { type: 'image/jpeg' }));
  if (iCanvas.width !== frame.width || iCanvas.height !== frame.height) {
    iCanvas.width = frame.width;
    iCanvas.height = frame.height;
  }
  iCtx.drawImage(bitmap, 0, 0);
  bitmap.close();
  $('iWait').hidden = true;
});

function pagePoint(e) {
  const r = iCanvas.getBoundingClientRect();
  return {
    x: Math.round(((e.clientX - r.left) / r.width) * iCanvas.width),
    y: Math.round(((e.clientY - r.top) / r.height) * iCanvas.height),
  };
}
const BUTTONS = ['left', 'middle', 'right'];
const modifiers = (e) => [e.shiftKey && 'shift', e.ctrlKey && 'control', e.altKey && 'alt', e.metaKey && 'meta'].filter(Boolean);
function sendInput(event) {
  if (interactItem) window.studio.browserInput(interactItem.source.id, event);
}
iCanvas.addEventListener('mousedown', (e) => {
  iCanvas.focus();
  sendInput({ type: 'mouseDown', ...pagePoint(e), button: BUTTONS[e.button] || 'left', clickCount: e.detail || 1, modifiers: modifiers(e) });
  e.preventDefault();
});
iCanvas.addEventListener('mouseup', (e) =>
  sendInput({ type: 'mouseUp', ...pagePoint(e), button: BUTTONS[e.button] || 'left', clickCount: e.detail || 1, modifiers: modifiers(e) }),
);
iCanvas.addEventListener('mousemove', (e) => sendInput({ type: 'mouseMove', ...pagePoint(e), modifiers: modifiers(e) }));
iCanvas.addEventListener('contextmenu', (e) => e.preventDefault());
iCanvas.addEventListener(
  'wheel',
  (e) => {
    sendInput({ type: 'mouseWheel', ...pagePoint(e), deltaX: -e.deltaX, deltaY: -e.deltaY, canScroll: true });
    e.preventDefault();
  },
  { passive: false },
);
// Electron names for non-character keys.
const KEY_NAMES = {
  ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Enter: 'Enter', Backspace: 'Backspace',
  Delete: 'Delete', Tab: 'Tab', Escape: 'Escape', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', ' ': 'Space',
};
iCanvas.addEventListener('keydown', (e) => {
  const named = KEY_NAMES[e.key];
  const keyCode = named || (e.key.length === 1 ? e.key : null);
  if (!keyCode) return;
  sendInput({ type: 'keyDown', keyCode, modifiers: modifiers(e) });
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) sendInput({ type: 'char', keyCode: e.key, modifiers: modifiers(e) });
  else if (e.key === 'Enter') sendInput({ type: 'char', keyCode: '\r' });
  sendInput({ type: 'keyUp', keyCode, modifiers: modifiers(e) });
  e.preventDefault();
  e.stopPropagation();
});
P('pBrowserInteract').addEventListener('click', () => {
  const item = selectedItem();
  if (item?.source.type === 'browser') openInteract(item);
});
$('iDone').addEventListener('click', closeInteract);
$('iRefresh').addEventListener('click', () => interactItem && window.studio.refreshBrowser(interactItem.source.id));

// --- Text --------------------------------------------------------------------

const hex6 = (c, fallback) => `#${((c || fallback).replace('#', '') + 'ff').slice(0, 6)}`;
const alphaOf = (c) => ((c || '').replace('#', '').length === 8 ? c.replace('#', '').slice(6, 8) : 'ff');

function renderTextProps(item) {
  const src = item.source;
  setValue('pText', src.captions ? '' : src.text || '');
  P('pText').disabled = Boolean(src.file) || Boolean(src.captions);
  P('pText').placeholder = src.captions ? 'Shows live captions (Settings → Output → Live captions)' : '';
  P('pCapLinesRow').hidden = !src.captions;
  P('pCapLines').value = String(src.lines || 2);
  P('pTextFile').textContent = src.file ? ltr(src.file) : 'No file';
  P('pTextFile').title = src.file || '';
  P('pTextFileClear').disabled = !src.file;

  const sel = P('pFont');
  const fonts = state.fonts || [];
  if (sel.dataset.count !== String(fonts.length) || sel.dataset.current !== src.font) {
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = 'Default (sans-serif)';
    sel.appendChild(def);
    const list = src.font && !fonts.includes(src.font) ? [src.font, ...fonts] : fonts;
    for (const f of list) {
      const opt = document.createElement('option');
      opt.value = f;
      opt.textContent = fonts.includes(f) ? f : `${f} (not installed)`;
      sel.appendChild(opt);
    }
    sel.dataset.count = String(fonts.length);
    sel.dataset.current = src.font;
  }
  sel.value = src.font || '';
  setValue('pFontSize', src.size ?? 64);
  P('pBold').classList.toggle('on', Boolean(src.bold));
  P('pItalic').classList.toggle('on', Boolean(src.italic));
  setValue('pTextColor', hex6(src.color, 'ffffff'));
  P('pGradientOn').checked = Boolean(src.gradient);
  setValue('pGradient', hex6(src.gradient, '5b8cff'));
  P('pGradient').disabled = !src.gradient;
  setValue('pOutline', src.outline ?? 0);
  setValue('pOutlineColor', hex6(src.outlineColor, '000000'));
  P('pShadowOn').checked = Boolean(src.shadow);
  setValue('pShadowColor', hex6(src.shadowColor, '000000'));
  P('pShadowColor').disabled = !src.shadow;
  P('pAlign').value = src.align || 'left';
  setValue('pWrap', src.wrap ?? 0);
}

function textProp(id, fn, event = 'input') {
  P(id).addEventListener(event, () => {
    const item = selectedItem();
    if (!item || item.source.type !== 'text') return;
    const patch = fn(P(id), item.source);
    if (!patch) return;
    item.source = { ...item.source, ...patch };
    changed({ props: false, lists: false });
  });
}
textProp('pText', (el) => ({ text: el.value }));
textProp('pCapLines', (el) => ({ lines: Number(el.value) || 2 }), 'change');
textProp('pFont', (el) => ({ font: el.value }), 'change');
textProp('pFontSize', (el) => (Number(el.value) >= 4 ? { size: Number(el.value) } : null));
textProp('pTextColor', (el, src) => ({ color: el.value + alphaOf(src.color) }));
textProp('pGradient', (el) => ({ gradient: `${el.value}ff` }));
textProp('pOutline', (el) => (Number(el.value) >= 0 ? { outline: Number(el.value) } : null));
textProp('pOutlineColor', (el) => ({ outlineColor: `${el.value}ff` }));
textProp('pShadowColor', (el, src) => ({ shadowColor: el.value + alphaOf(src.shadowColor || '#000000aa') }));
textProp('pAlign', (el) => ({ align: el.value }), 'change');
textProp('pWrap', (el) => (Number(el.value) >= 0 ? { wrap: Math.round(Number(el.value)) } : null));
for (const [id, key] of [['pBold', 'bold'], ['pItalic', 'italic']]) {
  P(id).addEventListener('click', () => {
    const item = selectedItem();
    if (!item) return;
    item.source = { ...item.source, [key]: !item.source[key] };
    changed({ lists: false });
  });
}
P('pGradientOn').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  item.source = { ...item.source, gradient: P('pGradientOn').checked ? `${P('pGradient').value}ff` : '' };
  changed({ lists: false });
});
P('pShadowOn').addEventListener('change', () => {
  const item = selectedItem();
  if (!item) return;
  item.source = { ...item.source, shadow: P('pShadowOn').checked };
  changed({ lists: false });
});
P('pTextFileBrowse').addEventListener('click', async () => {
  const item = selectedItem();
  if (!item) return;
  const [file] = await window.studio.pickFiles('text');
  if (!file) return;
  item.source = { ...item.source, file };
  changed({ lists: false });
});
P('pTextFile').addEventListener('click', () => P('pTextFileBrowse').click());
P('pTextFileClear').addEventListener('click', () => {
  const item = selectedItem();
  if (!item) return;
  item.source = { ...item.source, file: '' };
  changed({ lists: false });
});

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

const transition = () => (state.collection.transition ||= defaultTransition());
/** How long sound fades when scenes change (older collections: 1 s). */
const audioFadeMs = () => {
  const v = Number(transition().audioFadeMs);
  return Number.isFinite(v) ? v : 1000;
};
const NO_DURATION = new Set(['cut', 'stinger']);

/** Move is a Feature you can switch off; Scene as transition needs a scene. Otherwise: fade. */
function engineTransitionKind(kind) {
  if (kind === 'move' && !featureOn('move')) return 'fade';
  if (kind === 'scene' && !state.collection.scenes.some((s) => s.id === transition().scene)) return 'fade';
  return kind;
}

function renderTransition() {
  const t = transition();
  P('tKind').value = t.kind;
  setValue('tDuration', t.durationMs);
  P('tDuration').disabled = NO_DURATION.has(t.kind);
  P('tDuration').title = t.kind === 'stinger' ? 'Stingers last as long as their video' : 'Duration (ms)';

  if (!P('transitionModal').hidden) {
    P('tmKind').value = t.kind;
    setValue('tmDuration', t.durationMs);
    P('tmDurationField').hidden = NO_DURATION.has(t.kind);
    P('tmDirectionField').hidden = !(t.kind === 'slide' || t.kind === 'swipe');
    P('tmDirection').value = t.direction || 'left';
    const uses = (k) => t.kind === k || state.collection.scenes.some((s) => s.transition === k);
    const stinger = uses('stinger');
    P('tmStingerField').hidden = !stinger;
    P('tmPointField').hidden = !stinger && !uses('scene');
    P('tmPointLabel').textContent = stinger ? 'Switch point (ms into the video)' : 'Switch point (ms into the transition)';
    P('tmMoveHint').hidden = !uses('move');
    P('tmSceneTransField').hidden = !uses('scene');
    const sel = P('tmSceneTrans');
    sel.innerHTML = '<option value="">Choose a scene…</option>' + state.collection.scenes.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join('');
    sel.value = t.scene || '';
    P('tmStingerPath').textContent = t.stingerPath ? ltr(t.stingerPath) : 'No video chosen';
    P('tmStingerPath').title = t.stingerPath || '';
    setValue('tmPoint', t.stingerPointMs);
    P('tmAudioFade').value = String(audioFadeMs());
    const scene = currentScene();
    P('tmSceneName').textContent = scene.name;
    P('tmScene').value = scene.transition || '';
  }
}

function transitionChanged() {
  pushScene();
  saveSoon();
  renderTransition();
}

P('tKind').addEventListener('change', () => {
  transition().kind = P('tKind').value;
  if (transition().kind === 'stinger' && !transition().stingerPath) openTransition();
  if (transition().kind === 'scene' && !transition().scene) openTransition();
  transitionChanged();
});
P('tDuration').addEventListener('input', () => {
  const v = Number(P('tDuration').value);
  if (Number.isFinite(v) && v >= 0) transition().durationMs = Math.min(10000, Math.round(v));
  transitionChanged();
});

function openTransition() {
  P('transitionModal').hidden = false;
  renderTransition();
}
P('tMore').addEventListener('click', openTransition);
P('tmDone').addEventListener('click', () => (P('transitionModal').hidden = true));
P('transitionModal').addEventListener('click', (e) => {
  if (e.target === P('transitionModal')) P('transitionModal').hidden = true;
});
P('tmKind').addEventListener('change', () => {
  transition().kind = P('tmKind').value;
  transitionChanged();
});
P('tmDuration').addEventListener('input', () => {
  const v = Number(P('tmDuration').value);
  if (Number.isFinite(v) && v >= 0) transition().durationMs = Math.min(10000, Math.round(v));
  transitionChanged();
});
P('tmSceneTrans').addEventListener('change', () => {
  transition().scene = P('tmSceneTrans').value;
  transitionChanged();
});
P('tmAudioFade').addEventListener('change', () => {
  transition().audioFadeMs = Number(P('tmAudioFade').value);
  transitionChanged();
});
P('tmDirection').addEventListener('change', () => {
  transition().direction = P('tmDirection').value;
  transitionChanged();
});
P('tmPoint').addEventListener('input', () => {
  const v = Number(P('tmPoint').value);
  if (Number.isFinite(v) && v >= 0) transition().stingerPointMs = Math.round(v);
  transitionChanged();
});
async function pickStinger() {
  const [file] = await window.studio.pickFiles('stinger');
  if (!file) return;
  transition().stingerPath = file;
  transitionChanged();
}
P('tmStingerBrowse').addEventListener('click', pickStinger);
P('tmStingerPath').addEventListener('click', pickStinger);
P('tmScene').addEventListener('change', () => {
  const scene = currentScene();
  if (P('tmScene').value) scene.transition = P('tmScene').value;
  else delete scene.transition;
  transitionChanged();
});

// ---------------------------------------------------------------------------
// Preview overlay: selection box, move, resize, snapping
// ---------------------------------------------------------------------------

/** Preview pixels per canvas pixel. */
const viewScale = () => els.overlay.clientWidth / canvasW();

/** Top-most visible source under a canvas point (keeps the current selection if it's hit). */
function itemAt(p) {
  const sel = selectedItem();
  // Sources inside visible bundles can be grabbed directly on the canvas.
  const items = currentScene()
    .items.flatMap((i) => (i.source.type === 'bundle' ? (i.visible ? (bundleOf(i)?.items || []).map((c) => viewOf(i, c)) : []) : i.source.type === 'scene' ? [] : [i]))
    .filter((i) => i.visible && !i.hideOnMain); // vertical-only sources aren't on this canvas
  if (sel && sel.visible && !sel.hideOnMain && !['bundle', 'scene'].includes(sel.source.type) && hitTest(sel, p)) return sel;
  return [...items].reverse().find((i) => hitTest(i, p)) || null;
}

function toCanvas(e) {
  const r = els.overlay.getBoundingClientRect();
  const k = r.width / canvasW();
  return { x: (e.clientX - r.left) / k, y: (e.clientY - r.top) / k };
}

function hitTest(item, p) {
  const b = itemBox(item);
  if (!b) return false;
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const a = (-b.rot * Math.PI) / 180;
  const dx = p.x - cx;
  const dy = p.y - cy;
  const lx = dx * Math.cos(a) - dy * Math.sin(a);
  const ly = dx * Math.sin(a) + dy * Math.cos(a);
  return Math.abs(lx) <= Math.abs(b.w) / 2 && Math.abs(ly) <= Math.abs(b.h) / 2;
}

function renderOverlay(guides = []) {
  if (typeof renderVerticalOverlay === 'function') renderVerticalOverlay();
  els.overlay.innerHTML = '';
  if (!state.collection) return; // can fire (via ResizeObserver) before the collection loads
  const item = selectedItem();
  const k = viewScale();
  const box = item && !raw(item).hideOnMain && itemBox(item); // vertical-only: selected in the vertical pane
  if (box) {
    const el = document.createElement('div');
    el.className = `sel-box${item.locked ? ' locked' : ''}`;
    el.style.left = `${box.x * k}px`;
    el.style.top = `${box.y * k}px`;
    el.style.width = `${Math.abs(box.w) * k}px`;
    el.style.height = `${Math.abs(box.h) * k}px`;
    el.style.transform = `rotate(${box.rot}deg)`;
    // Resize handles only for unrotated, unlocked items in Phase 1a.
    if (!item.locked && !state.collection.previewLocked && box.rot % 360 === 0) {
      for (const h of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
        const hd = document.createElement('div');
        hd.className = 'handle';
        hd.dataset.h = h;
        el.appendChild(hd);
      }
    }
    els.overlay.appendChild(el);
  }
  for (const g of guides) {
    const el = document.createElement('div');
    el.className = `guide ${g.axis}`;
    if (g.axis === 'v') el.style.left = `${g.pos * k}px`;
    else el.style.top = `${g.pos * k}px`;
    els.overlay.appendChild(el);
  }
}

const HANDLE_DIRS = {
  nw: [-1, -1], n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0],
};

els.overlay.addEventListener('contextmenu', (e) => openSourceMenu(e, itemAt(toCanvas(e))));
els.sourceList.addEventListener('contextmenu', (e) => openSourceMenu(e, null));

els.overlay.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  const p = toCanvas(e);
  const handle = e.target.closest('.handle')?.dataset.h;
  const sel = selectedItem();

  const locked = Boolean(state.collection.previewLocked);
  if (handle && sel && !locked) {
    state.drag = { mode: 'resize', handle, start: p, item: sel, box: itemBox(sel), crop: croppedSize(sel) };
    e.preventDefault();
    return;
  }

  const hit = itemAt(p);

  state.selectedId = hit ? hit.id : null;
  if (hit && !hit.locked && !locked) {
    state.drag = { mode: 'move', start: p, item: hit, orig: { ...hit.transform }, box: itemBox(hit) };
  }
  renderLists();
  renderProps();
  renderOverlay();
  e.preventDefault();
});

window.addEventListener('mousemove', (e) => {
  const d = state.drag;
  if (!d) return;
  const p = toCanvas(e);
  const dx = p.x - d.start.x;
  const dy = p.y - d.start.y;
  const t = d.item.transform;
  const guides = [];

  if (d.mode === 'move') {
    let nx = d.orig.x + dx;
    let ny = d.orig.y + dy;
    if (!e.altKey && d.box) {
      // Snap the box's edges and centre to the canvas edges and centre (hold Alt to disable).
      const tol = 8 / viewScale();
      const w = Math.abs(d.box.w);
      const h = Math.abs(d.box.h);
      const snap = (pos, size, total, axis) => {
        for (const [offset, target] of [[0, 0], [size, total], [size / 2, total / 2], [0, total / 2], [size, total / 2]]) {
          if (Math.abs(pos + offset - target) < tol) {
            guides.push({ axis, pos: target });
            return target - offset;
          }
        }
        return pos;
      };
      nx = snap(nx, w, canvasW(), 'v');
      ny = snap(ny, h, canvasH(), 'h');
    }
    t.x = Math.round(nx);
    t.y = Math.round(ny);
  } else if (d.mode === 'resize' && d.box && d.crop) {
    const [hx, hy] = HANDLE_DIRS[d.handle];
    const b = d.box;
    let w = hx ? b.w + hx * dx : b.w;
    let h = hy ? b.h + hy * dy : b.h;
    if (hx && hy && !e.shiftKey) {
      // Corners keep the aspect ratio (hold Shift for free resize).
      const fx = w / b.w;
      const fy = h / b.h;
      const f = Math.abs(fx - 1) > Math.abs(fy - 1) ? fx : fy;
      w = b.w * f;
      h = b.h * f;
    }
    w = Math.max(4, w);
    h = Math.max(4, h);
    t.x = Math.round(hx === -1 ? b.x + b.w - w : b.x);
    t.y = Math.round(hy === -1 ? b.y + b.h - h : b.y);
    t.scaleX = w / d.crop.w;
    t.scaleY = h / d.crop.h;
  }

  pushScene();
  renderProps();
  renderOverlay(guides);
});

window.addEventListener('mouseup', () => {
  if (!state.drag) return;
  state.drag = null;
  saveSoon();
  renderOverlay();
});

new ResizeObserver(() => renderOverlay()).observe(els.overlay);

// Keyboard: arrows nudge, Delete removes, Escape deselects.
window.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea') || document.querySelector('.modal-backdrop:not([hidden])')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
    pasteItem();
    return;
  }
  const item = selectedItem();
  if (!item) return;
  const step = e.shiftKey ? 10 : 1;
  const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
  if ((e.ctrlKey || e.metaKey) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    reorder(item, e.key === 'ArrowUp' ? (e.shiftKey ? 'front' : 'forward') : e.shiftKey ? 'back' : 'backward');
    e.preventDefault();
  } else if (moves[e.key] && !item.locked && !state.collection.previewLocked) {
    item.transform.x += moves[e.key][0];
    item.transform.y += moves[e.key][1];
    changed({ lists: false });
    e.preventDefault();
  } else if (e.key === 'Delete') {
    deleteSelected();
  } else if (e.key === 'F2') {
    renameItem(item);
    e.preventDefault();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
    state.clipboard = cloneItem(item);
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd' && item.source.type !== 'bundle') {
    const copy = cloneItem(item);
    const list = containerOf(item);
    list.splice(indexIn(list, item) + 1, 0, copy);
    state.selectedId = copy.id;
    changed();
    e.preventDefault();
  } else if (e.key === 'Escape') {
    state.selectedId = null;
    changed();
  }
});

// ---------------------------------------------------------------------------
// Audio mixer
// ---------------------------------------------------------------------------

const VOL_MIN_DB = -60;
const VOL_MAX_DB = 10;
const fmtDb = (db) => (db <= VOL_MIN_DB ? '-∞ dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`);
const meterPos = (peak) => (peak <= 0 ? 0 : clamp((20 * Math.log10(peak) - VOL_MIN_DB) / -VOL_MIN_DB, 0, 1));

/** Per-strip meter state (smoothed fall-off and peak hold), keyed by audio source id. */
const meters = new Map();

function audioChanged({ render = true } = {}) {
  sendRemoteState();
  pushAudio();
  saveSoon();
  if (render) renderMixer();
}

/** How an app reads in the mixer: "Spotify.exe" → "Spotify"; on macOS apps are stored by bundle
 * id ("com.spotify.client"), shown by their name. */
const appLabel = (process) => {
  if (/\.exe$/i.test(process) || !/^[\w-]+(\.[\w-]+)+$/.test(process)) return process.replace(/\.exe$/i, '');
  const known = (state.audioApps || []).find((a) => a.process.toLowerCase() === process.toLowerCase());
  if (known?.title) return known.title;
  // Not running: guess from the id ("com.spotify.client" → "Spotify").
  const parts = process.split('.').filter((p) => !/^(client|app|desktop|mac|macos|osx|xos|stable)$/i.test(p));
  const name = parts[parts.length - 1] || process;
  return name.charAt(0).toUpperCase() + name.slice(1);
};

function deviceOptions(a) {
  if (a.kind === 'app') {
    const apps = state.audioApps || [];
    const opts = a.device ? [] : [{ value: '', label: 'Choose an app…' }];
    for (const app of apps) {
      const title = app.title && app.title !== app.process && app.title !== appLabel(app.process) ? ` — ${app.title}` : '';
      opts.push({ value: app.process, label: `${appLabel(app.process)}${title}${app.hasAudio ? '  ♪' : ''}` });
    }
    if (a.device && !apps.some((x) => x.process.toLowerCase() === a.device.toLowerCase())) {
      opts.push({ value: a.device, label: `${appLabel(a.device)} (not running)` });
    }
    return opts;
  }
  const list = a.kind === 'input' ? state.audioDevices.inputs : state.audioDevices.outputs;
  const def = list.find((d) => d.isDefault);
  const opts = [{ value: '', label: `Default${def ? ` (${def.name})` : ''}` }];
  for (const d of list) opts.push({ value: d.name, label: d.name });
  if (a.device && !list.some((d) => d.name === a.device)) opts.push({ value: a.device, label: `${a.device} (not connected)` });
  return opts;
}

// --- Remote control (Stream Deck, Touch Portal, Companion, scripts) ----------------------------
// main.js runs the WebSocket server; commands come here because the window owns the scenes and
// the mixer. The protocol is in docs/remote-api.md.

const byIdOrName = (list, key) => {
  const k = String(key ?? '').trim();
  return list.find((x) => x.id === k) || list.find((x) => (x.name || '').toLowerCase() === k.toLowerCase()) || null;
};

/** The sources a remote can show/hide in a scene: its own, plus the sources of its bundles. */
function remoteSources(scene) {
  const out = [];
  for (const item of scene.items) {
    out.push({ item, holder: null });
    for (const c of bundleOf(item)?.items || []) out.push({ item: c, holder: item });
  }
  return out;
}
const sourceVisible = ({ item, holder }) => (holder ? (overrideOf(holder, item)?.visible ?? item.visible) : item.visible);
function setSourceVisible({ item, holder }, on) {
  const ov = holder && overrideOf(holder, item);
  if (ov) ov.visible = on;
  else item.visible = on;
}

function buildRemoteState() {
  const c = state.collection;
  if (!c) return null;
  return {
    scenes: c.scenes.map((sc) => ({
      id: sc.id,
      name: sc.name,
      sources: remoteSources(sc).map((x) => ({ id: x.item.id, name: x.item.name, type: x.item.source.type, visible: Boolean(sourceVisible(x)), bundle: x.holder ? x.holder.name : undefined })),
    })),
    program: programScene()?.id || '',
    preview: studioOn() ? currentScene().id : '',
    studioMode: studioOn(),
    streaming: Boolean(state.streaming),
    recording: Boolean(state.recording),
    bitrateKbps: Number(state.settings?.streamBitrateKbps) || 0,
    strips: c.audio.map((a) => ({ id: a.id, name: a.name, kind: a.kind, muted: Boolean(levelOf(a).muted), volumeDb: levelOf(a).volumeDb ?? 0 })),
    pads: soundPads().map((p) => ({ id: p.id, name: p.name, color: p.color })),
  };
}

let remoteTimer = null;
function sendRemoteState() {
  if (remoteTimer) return;
  remoteTimer = setTimeout(() => {
    remoteTimer = null;
    const st = buildRemoteState();
    if (st) window.studio.remoteState(JSON.stringify(st));
  }, 60);
}

async function runRemote(cmd) {
  const c = state.collection;
  if (!state.ready || !c) throw new Error('Metrr is still starting.');
  const want = (v, current) => (typeof v === 'boolean' ? v : !current);
  switch (cmd.op) {
    case 'scene': {
      const sc = byIdOrName(c.scenes, cmd.scene);
      if (!sc) throw new Error(`No scene called “${cmd.scene}”.`);
      if (cmd.preview && studioOn()) switchScene(sc.id);
      else goToScene(sc.id, cmd.transition || '');
      return { scene: sc.id };
    }
    case 'transition':
      if (!studioOn()) throw new Error('Studio Mode is off.');
      sendToProgram(Boolean(cmd.cut));
      return null;
    case 'studioMode':
      setStudio(want(cmd.value, studioOn()));
      return { studioMode: studioOn() };
    case 'mute': {
      const a = byIdOrName(c.audio, cmd.strip);
      if (!a) throw new Error(`No mixer strip called “${cmd.strip}”.`);
      const L = levelOf(a);
      L.muted = want(cmd.value, Boolean(L.muted));
      audioChanged();
      return { muted: L.muted };
    }
    case 'volume': {
      const a = byIdOrName(c.audio, cmd.strip);
      if (!a) throw new Error(`No mixer strip called “${cmd.strip}”.`);
      const L = levelOf(a);
      const next = Number.isFinite(cmd.db) ? cmd.db : (L.volumeDb ?? 0) + (Number(cmd.delta) || 0);
      L.volumeDb = clamp(Math.round(next * 2) / 2, VOL_MIN_DB, VOL_MAX_DB);
      audioChanged();
      return { volumeDb: L.volumeDb };
    }
    case 'source': {
      const sc = cmd.scene ? byIdOrName(c.scenes, cmd.scene) : programScene();
      if (!sc) throw new Error(`No scene called “${cmd.scene}”.`);
      const list = remoteSources(sc);
      const k = String(cmd.source ?? '');
      const hit = list.find((x) => x.item.id === k) || list.find((x) => (x.item.name || '').toLowerCase() === k.toLowerCase());
      if (!hit) throw new Error(`No source called “${cmd.source}” in “${sc.name}”.`);
      setSourceVisible(hit, want(cmd.value, sourceVisible(hit)));
      changed({ props: false });
      return { visible: Boolean(sourceVisible(hit)) };
    }
    case 'stream':
      if (want(cmd.value, state.streaming) !== Boolean(state.streaming)) await toggleStream({ ask: false });
      return { streaming: Boolean(state.streaming) };
    case 'record':
      if (want(cmd.value, state.recording) !== Boolean(state.recording)) await toggleRecording();
      return { recording: Boolean(state.recording) };
    case 'pad': {
      const pad = byIdOrName(soundPads(), cmd.pad);
      if (!pad) throw new Error(`No sound pad called “${cmd.pad}”.`);
      await playPad(pad);
      return null;
    }
    case 'stopSounds':
      stopAllSounds();
      return null;
    case 'bitrate': {
      if (!state.streaming) throw new Error('Not live.');
      const now = Number(els.brInput.value) || state.settings.streamBitrateKbps;
      setBitrate(Number.isFinite(cmd.kbps) ? cmd.kbps : now + (Number(cmd.delta) || 0));
      return { bitrateKbps: Number(els.brInput.value) };
    }
    case 'screenshot':
      return { file: await takeScreenshot() };
    case 'replay':
      return { file: await saveReplay(cmd.source === 'deck' ? 'deck' : 'api') };
    case 'saveClip': {
      // Every field optional: the Settings → Output defaults fill the rest.
      const opts = { source: ['deck', 'hotkey', 'app', 'api'].includes(cmd.source) ? cmd.source : 'api' };
      for (const k of ['seconds', 'after']) if (Number.isFinite(cmd[k])) opts[k] = cmd[k];
      for (const k of ['twitchMarker', 'twitchClip']) if (typeof cmd[k] === 'boolean') opts[k] = cmd[k];
      if (typeof cmd.label === 'string') opts.label = cmd.label;
      const clip = await window.studio.saveClip(opts);
      return { folder: clip.folder, seconds: clip.seconds, editable: clip.editable };
    }
    default:
      throw new Error(`Unknown command “${cmd.op}”.`);
  }
}
window.studio.onRemoteCommand(runRemote);

// Settings → Remote tab.
async function renderRemoteSettings(st) {
  st ||= await window.studio.remoteGet();
  $('rEnabled').checked = st.enabled;
  $('rPort').value = String(st.port);
  $('rLan').checked = st.lan;
  if (document.activeElement !== $('rPassword') && st.password !== undefined) $('rPassword').value = st.password;
  const box = $('rStatus');
  box.dataset.state = st.error ? 'error' : st.running ? 'on' : 'off';
  box.textContent = st.error
    ? st.error
    : st.running
      ? `On · ${st.clients || 0} connected · ws://${st.lan ? st.addresses.slice(-1)[0] : '127.0.0.1'}:${st.port}`
      : 'Off';
}
window.studio.onRemoteStatus((st) => {
  if (!els.settingsModal.hidden) renderRemoteSettings({ ...st, password: undefined });
});
const remotePatch = async (patch) => renderRemoteSettings(await window.studio.remoteConfigure(patch));
$('rEnabled').addEventListener('change', () => remotePatch({ enabled: $('rEnabled').checked }));
$('rLan').addEventListener('change', () => remotePatch({ lan: $('rLan').checked }));
$('rPort').addEventListener('change', () => {
  const port = Math.round(Number($('rPort').value));
  if (port >= 1024 && port <= 65535) remotePatch({ port });
});
$('rPassword').addEventListener('change', () => remotePatch({ password: $('rPassword').value.trim() }));
$('rPasswordNew').addEventListener('click', () => {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  const pw = btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, '').slice(0, 12);
  $('rPassword').value = pw;
  remotePatch({ password: pw });
});
$('rPasswordCopy').addEventListener('click', () => {
  navigator.clipboard.writeText($('rPassword').value).then(() => showMessage('Password copied', 'ok'));
});
$('rStreamDeck').addEventListener('click', async () => {
  const r = await window.studio.installStreamDeck();
  showMessage(r.ok ? 'Stream Deck is installing the Metrr plugin. Then drag Metrr actions onto your keys.' : r.error, r.ok ? 'ok' : 'error');
});

// --- Menu help: one line at the bottom of a menu says what the item under the pointer does ----

const MENU_HELP = {
  display: 'Everything on one monitor.',
  window: 'One app’s window, even when it’s behind others.',
  game: 'A fullscreen game; picks up whichever game you start.',
  camera: 'A webcam or capture card (console, camera).',
  media: 'A video or music file; loops if you like.',
  image: 'A picture: logo, frame, background (PNG, JPG, GIF…).',
  slideshow: 'Several pictures that change on a timer.',
  bundle: 'Group sources once and drop the same group into many scenes.',
  'widget:starting': 'Counts down to your start time when this scene goes live.',
  'widget:brb': 'Counts up how long you’ve been away.',
  'widget:countdown': 'Counts down from any time you set.',
  'widget:uptime': 'How long you’ve been live.',
  'widget:stopwatch': 'Start / stop / reset, also from a hotkey.',
  'widget:clock': 'The time of day.',
  'widget:deaths': 'A death counter you bump with a hotkey.',
  'widget:counter': 'Any number you count up or down with hotkeys.',
  'widget:giveaway': 'Chat types !enter; draw a winner with a slot-reel finish. No login.',
  'widget:chatbox': 'Your Twitch chat on stream, with 7TV, BTTV and FFZ emotes, badges and name paints.',
  'widget:alerts': 'Follows, subs, gifts, bits and raids. Set the words, image and sound in Settings → Alerts.',
  'widget:goal': 'A bar that fills toward a follower, sub or bits goal.',
  'widget:subathon': 'Counts down, and subs, gifts and bits add time. Start it from its Properties.',
  browser: 'A web page: alerts, chat boxes, widgets from other services.',
  text: 'Words on screen, typed or read live from a text file.',
  color: 'A solid colour block, for backgrounds and bars.',
  gradient: 'A smooth blend of up to four colours; it can slowly spin.',
  noise: 'Moving clouds, smoke or cells: animated backgrounds and fog.',
  input: 'A microphone, or an input on your audio mixer.',
  output: 'Everything you hear on a speaker / headset output.',
  app: 'Just one app’s sound, like Spotify or a game.',
  soundboard: 'Sound pads you play with a click or a hotkey.',
};
for (const menu of document.querySelectorAll('#sourceMenu, #audioMenu')) {
  const help = document.createElement('div');
  help.className = 'menu-help';
  help.textContent = 'Point at an item to see what it does.';
  menu.appendChild(help);
  menu.addEventListener('mouseover', (e) => {
    const b = e.target.closest('button');
    const key = b?.dataset.add || b?.dataset.audio;
    if (key && MENU_HELP[key]) help.textContent = MENU_HELP[key];
  });
}

// --- Exit -------------------------------------------------------------------------------------

$('exitBtn').addEventListener('click', () => window.studio.exitApp());
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === 'KeyQ') {
    e.preventDefault();
    window.studio.exitApp();
  }
});
window.studio.onFlush(async () => {
  clearTimeout(saveTimer);
  await window.studio.saveCollection(state.collection);
});
window.studio.onExiting(() => {
  $('exitOverlay').hidden = false;
});
window.studio.onExitStep(({ id, label, state: st }) => {
  $('exitOverlay').hidden = false;
  const list = $('exitSteps');
  let li = list.querySelector(`[data-step="${id}"]`);
  if (!li) {
    li = document.createElement('li');
    li.dataset.step = id;
    li.innerHTML = '<span class="exit-mark"></span><span class="exit-label"></span>';
    list.appendChild(li);
  }
  li.querySelector('.exit-label').textContent = st === 'skip' ? `${label} (took too long, skipped)` : label;
  li.dataset.state = st;
});

// --- Cameras kept on: no sensor start-up wait when you switch back to them ----------------------

const keptCameras = () => (state.collection.keepCameras ||= {});
const isCameraKept = (device) => Boolean(device && state.collection.keepCameras?.[device]);
const cameraName = (item) => item.name || 'Camera';

function setCameraKept(device, on, name) {
  if (on) {
    const use = cameraUses(device)[0];
    keptCameras()[device] = { name, width: use?.width ?? 0, height: use?.height ?? 0, fps: use?.fps ?? 0 };
  } else {
    delete keptCameras()[device];
  }
  changed();
  renderKeptCameras();
  if (on) showMessage(`${name} stays on now, even when no scene shows it. Switching to it is instant.`);
}

/** Every camera source (in any scene or bundle) using this device, live scene first. */
function cameraUses(device) {
  const uses = [];
  const live = programScene();
  const ordered = [live, ...state.collection.scenes.filter((sc) => sc !== live)];
  for (const scene of ordered) {
    for (const i of flattenItems(scene.items, '', 0, new Set([scene.id]))) {
      if (i.source.type === 'camera' && i.source.device === device) uses.push(i.source);
    }
  }
  return uses;
}

/** What the engine keeps running: the same settings the scenes use, so they share one capture. */
function keepCamerasForEngine() {
  return Object.entries(state.collection.keepCameras || {})
    // Paused after a crash: stays off until you turn it back on, kept or not.
    .filter(([device]) => !cameraUses(device).some((src) => isPausedKey(JSON.stringify(src))))
    .map(([device, kept]) => {
    const use = cameraUses(device)[0];
    if (use) Object.assign(kept, { width: use.width, height: use.height, fps: use.fps });
    return { device, width: kept.width || 0, height: kept.height || 0, fps: kept.fps || 0 };
  });
}

function renderKeptCameras() {
  const btn = $('statCams');
  const kept = Object.entries(state.collection.keepCameras || {});
  btn.hidden = !kept.length;
  btn.textContent = kept.length === 1 ? `● ${kept[0][1].name} kept on` : `● ${kept.length} cameras kept on`;
}
$('statCams').addEventListener('click', (e) => {
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  const kept = Object.entries(state.collection.keepCameras || {});
  showContextMenu(r.left, r.top - 8 - (kept.length + 2) * 30, [
    { label: 'Kept on (instant switching):', disabled: true },
    ...kept.map(([device, k]) => ({ label: k.name, checked: true, hint: cameraUses(device).length ? '' : 'in no scene', action: () => setCameraKept(device, false, k.name) })),
    '-',
    { label: 'Turn all off when not shown', action: () => {
        state.collection.keepCameras = {};
        changed();
        renderKeptCameras();
      } },
  ]);
});

// --- Scene audio: each strip can sound different (or be off) in each scene --------------------
//
// A strip's own fader is its normal level. `strip.sceneLevels[sceneId] = { volumeDb, muted }`
// overrides it while that scene is live. Switching scenes glides every strip to its new level in
// the engine, over the transition's sound fade (so the Starting Soon music fades down as you go
// to the game, and comes back up on BRB).

/** The level a strip has right now: the live scene's own, or its normal fader. Edits go here too. */
function levelOf(a) {
  const sc = programScene();
  return (sc && a.sceneLevels?.[sc.id]) || a;
}

/** Older collections kept whole "scene mixes"; turn them into per-strip scene levels. */
function migrateSceneMixes() {
  const c = state.collection;
  const base = c.mixBase || {};
  // While a scene with its own mix was live, the faders held that scene's values: put the normal ones back.
  for (const a of c.audio) {
    if (base[a.id]) {
      a.volumeDb = base[a.id].volumeDb;
      a.muted = base[a.id].muted;
    }
  }
  for (const sc of c.scenes) {
    if (!sc.mix) continue;
    for (const a of c.audio) {
      const m = sc.mix[a.id];
      if (!m) continue;
      if (m.volumeDb !== a.volumeDb || Boolean(m.muted) !== Boolean(a.muted)) (a.sceneLevels ||= {})[sc.id] = { volumeDb: m.volumeDb, muted: Boolean(m.muted) };
    }
    delete sc.mix;
  }
  delete c.mixBase;
}

const hasSceneAudio = (sc) => state.collection.audio.some((a) => a.sceneLevels?.[sc?.id]);
let audioSceneId = null;
let audioGlideMs = 0; // sent with the next push only: the scene-change glide

/** Called whenever scenes are pushed: a new live scene glides the strips to its levels. */
function followSceneMix() {
  const live = programScene();
  if (!live || live.id === audioSceneId) return;
  const first = audioSceneId === null;
  audioSceneId = live.id;
  if (!first) audioGlideMs = audioFadeMs();
  pushAudio();
  audioGlideMs = 0;
  renderMixer();
  renderSceneMixButton();
}

function renderSceneMixButton() {
  const btn = $('sceneMixBtn');
  const live = programScene();
  const n = state.collection.audio.filter((a) => a.sceneLevels && Object.keys(a.sceneLevels).length).length;
  btn.classList.toggle('on', n > 0);
  btn.title = n ? `Scene audio: ${n} strip${n === 1 ? '' : 's'} change level between scenes` : 'Scene audio: set strips louder, quieter or off per scene';
  for (const li of document.querySelectorAll('#sceneList li')) {
    const sc = state.collection.scenes.find((x) => x.id === li.dataset.id);
    li.classList.toggle('has-mix', hasSceneAudio(sc));
  }
  void live;
}

$('sceneMixBtn').addEventListener('click', () => openSceneAudio());

const SCENE_LEVELS = [
  ['', 'Normal'],
  ['m', 'Off'],
  ['-3', '−3 dB'],
  ['-6', '−6 dB'],
  ['-10', '−10 dB'],
  ['-15', '−15 dB'],
  ['-20', '−20 dB'],
  ['-25', '−25 dB'],
  ['-30', '−30 dB'],
  ['-40', '−40 dB'],
];

/** Scene audio: a grid of strips × scenes. */
function openSceneAudio(focusStrip) {
  const c = state.collection;
  const grid = $('saGrid');
  grid.innerHTML = '';
  grid.style.setProperty('--cols', String(c.scenes.length));
  const head = document.createElement('div');
  head.className = 'sa-row sa-head';
  head.innerHTML = '<span class="sa-strip"></span>';
  for (const sc of c.scenes) {
    const h = document.createElement('span');
    h.className = `sa-scene${sc.id === programScene()?.id ? ' live' : ''}`;
    h.textContent = sc.name;
    h.title = sc.id === programScene()?.id ? `${sc.name} (live now)` : sc.name;
    head.appendChild(h);
  }
  grid.appendChild(head);
  for (const a of c.audio) {
    const row = document.createElement('div');
    row.className = `sa-row${focusStrip === a ? ' focus' : ''}`;
    const name = document.createElement('span');
    name.className = 'sa-strip';
    name.textContent = a.name;
    name.title = `Normal = this strip's own fader (${a.muted ? 'muted' : fmtDb(a.volumeDb)})`;
    row.appendChild(name);
    for (const sc of c.scenes) {
      const sel = document.createElement('select');
      const lv = a.sceneLevels?.[sc.id];
      const value = !lv ? '' : lv.muted ? 'm' : String(lv.volumeDb);
      for (const [v, label] of SCENE_LEVELS) sel.insertAdjacentHTML('beforeend', `<option value="${v}">${label}</option>`);
      // A level set by moving the fader (not in the list) shows as itself.
      if (!SCENE_LEVELS.some(([v]) => v === value)) sel.insertAdjacentHTML('beforeend', `<option value="${value}">${fmtDb(Number(value))}</option>`);
      sel.value = value;
      sel.classList.toggle('set', value !== '');
      sel.addEventListener('change', () => {
        setSceneLevel(a, sc, sel.value);
        sel.classList.toggle('set', sel.value !== '');
      });
      row.appendChild(sel);
    }
    grid.appendChild(row);
  }
  $('saFade').value = String(audioFadeMs());
  $('sceneAudioModal').hidden = false;
}

function setSceneLevel(a, sc, value) {
  if (value === '') {
    if (a.sceneLevels) delete a.sceneLevels[sc.id];
    if (a.sceneLevels && !Object.keys(a.sceneLevels).length) delete a.sceneLevels;
  } else {
    (a.sceneLevels ||= {})[sc.id] = value === 'm' ? { volumeDb: a.volumeDb, muted: true } : { volumeDb: Number(value), muted: false };
  }
  // The live scene changing: glide there too, so you hear it as you set it.
  if (sc.id === programScene()?.id) {
    audioGlideMs = 400;
    pushAudio();
    audioGlideMs = 0;
  }
  saveSoon();
  sendRemoteState();
  renderMixer();
  renderSceneMixButton();
}

$('saFade')?.addEventListener('change', () => {
  transition().audioFadeMs = Number($('saFade').value);
  transitionChanged();
});
$('saDone')?.addEventListener('click', () => ($('sceneAudioModal').hidden = true));
$('sceneAudioModal')?.addEventListener('click', (e) => e.target === $('sceneAudioModal') && ($('sceneAudioModal').hidden = true));

// --- Soundboard: sound pads that play through their own mixer strip -----------------------------

const PAD_COLORS = ['#7c5cff', '#ff5c8a', '#ffb020', '#2ed39a', '#33b5ff', '#ff7a45', '#c86bff', '#9aa4b2'];
const SOUND_EXT = /\.(mp3|wav|ogg|flac|m4a|aac|opus|webm)$/i;
const soundPads = () => state.collection.soundboard?.pads || [];
const fileBase = (f) => String(f).split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
let padListening = null; // pad id (or '*stop') waiting for a hotkey
const padMissing = new Set(); // pads whose file couldn't be played

function ensureSoundboardStrip() {
  let strip = state.collection.audio.find((a) => a.kind === 'soundboard');
  if (!strip) {
    strip = { id: uid(), name: 'Soundboard', kind: 'soundboard', device: '', volumeDb: -6, muted: false, tracks: 1, monitor: 'both' };
    state.collection.audio.push(strip);
  }
  return strip;
}

function addPads(files) {
  const sb = (state.collection.soundboard ||= { pads: [] });
  const start = sb.pads.length;
  for (const [i, file] of files.entries()) {
    sb.pads.push({ id: uid(), name: fileBase(file).slice(0, 24), file, volumeDb: 0, color: PAD_COLORS[(start + i) % PAD_COLORS.length], hotkey: '' });
  }
  ensureSoundboardStrip();
  audioChanged();
  saveSoon();
  renderSoundboard();
}

async function playPad(pad) {
  const strip = ensureSoundboardStrip();
  const el = document.querySelector(`.pad[data-id="${pad.id}"]`);
  if (el) {
    el.classList.remove('hit');
    void el.offsetWidth;
    el.classList.add('hit');
  }
  if (strip.muted) showMessage('The Soundboard strip is muted, so pads are silent. Unmute it in the mixer.');
  try {
    await window.studio.playSound(pad.file, 10 ** ((pad.volumeDb || 0) / 20));
    padMissing.delete(pad.id);
    el?.classList.remove('missing');
  } catch (e) {
    padMissing.add(pad.id);
    el?.classList.add('missing');
    showMessage(`“${pad.name}”: ${cleanError(e)}`, 'error');
  }
  watchSoundsPlaying();
}

let playingTimer = null;
function watchSoundsPlaying() {
  if (playingTimer) return;
  const tick = async () => {
    const n = await window.studio.soundsPlaying().catch(() => 0);
    const stop = $('padStop');
    if (stop) {
      stop.classList.toggle('live', n > 0);
      stop.querySelector('.pad-count').textContent = n ? `${n} playing` : 'Nothing playing';
    }
    playingTimer = n > 0 ? setTimeout(tick, 150) : null;
  };
  playingTimer = setTimeout(tick, 60);
}

function stopAllSounds() {
  window.studio.stopSounds();
  watchSoundsPlaying();
}

const keyLabel = (accel) => (accel ? accel.replace(/(^|\+)num/, '$1Num') : '');

function renderSoundboard() {
  const board = $('soundboard');
  const sb = state.collection.soundboard || { pads: [] };
  const strip = state.collection.audio.find((a) => a.kind === 'soundboard');
  board.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'pad-head';
  head.innerHTML = `<button class="pad-stop" id="padStop" title="Stop every sound that's playing"><span class="pad-stop-icon"></span><span><b>Stop all</b><span class="pad-count">Nothing playing</span></span></button>
    <button class="pad-key pad-stop-key" title="Hotkey for Stop all"></button>
    <span class="pad-route"></span>`;
  head.querySelector('#padStop').addEventListener('click', stopAllSounds);
  const stopKey = head.querySelector('.pad-stop-key');
  stopKey.textContent = padListening === '*stop' ? 'Press a key…' : sb.stopKey ? keyLabel(sb.stopKey) : 'Set key';
  stopKey.classList.toggle('listening', padListening === '*stop');
  stopKey.addEventListener('click', () => listenForPadKey('*stop'));
  head.querySelector('.pad-route').textContent = strip
    ? `Plays through the “${strip.name}” strip${strip.muted ? ' (muted)' : ''} · track ${[1, 2, 3, 4, 5, 6].filter((t) => strip.tracks & (1 << (t - 1))).join(', ') || 'none'}`
    : '';
  board.appendChild(head);

  const grid = document.createElement('div');
  grid.className = 'pad-grid';
  for (const pad of sb.pads) {
    const el = document.createElement('button');
    el.className = `pad${padMissing.has(pad.id) ? ' missing' : ''}`;
    el.dataset.id = pad.id;
    el.style.setProperty('--pad', pad.color || PAD_COLORS[0]);
    el.title = `${pad.file}\nClick to play · right-click for options`;
    el.innerHTML = `<span class="pad-glow"></span><span class="pad-name"></span><span class="pad-meta"><span class="pad-vol"></span><span class="pad-key"></span></span>`;
    el.querySelector('.pad-name').textContent = pad.name;
    el.querySelector('.pad-vol').textContent = pad.volumeDb ? `${pad.volumeDb > 0 ? '+' : ''}${pad.volumeDb} dB` : '';
    const key = el.querySelector('.pad-key');
    key.textContent = padListening === pad.id ? 'Press a key…' : keyLabel(pad.hotkey);
    key.classList.toggle('listening', padListening === pad.id);
    key.classList.toggle('failed', Boolean(pad.hotkey && state.failedHotkeys?.has(pad.hotkey)));
    el.addEventListener('click', () => playPad(pad));
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      padMenu(pad, e.clientX, e.clientY);
    });
    grid.appendChild(el);
  }
  const add = document.createElement('button');
  add.className = 'pad pad-add';
  add.innerHTML = '<span class="pad-plus">+</span><span class="pad-name">Add sounds</span><span class="pad-meta">or drop files here</span>';
  add.addEventListener('click', async () => {
    const files = await window.studio.pickFiles('sound', true);
    if (files.length) addPads(files);
  });
  grid.appendChild(add);
  board.appendChild(grid);
  if (playingTimer === null) watchSoundsPlaying();
}

function padMenu(pad, x, y) {
  const sb = state.collection.soundboard;
  const changed = () => {
    saveSoon();
    syncHotkeys();
    renderSoundboard();
  };
  showContextMenu(x, y, [
    { label: 'Play', action: () => playPad(pad) },
    '-',
    { label: 'Rename…', action: () => renamePad(pad) },
    { label: 'Change sound file…', action: async () => {
        const [file] = await window.studio.pickFiles('sound');
        if (file) {
          pad.file = file;
          padMissing.delete(pad.id);
          changed();
        }
      } },
    { label: 'Volume', submenu: [6, 3, 0, -3, -6, -10, -15, -20].map((db) => ({ label: `${db > 0 ? '+' : ''}${db} dB`, checked: (pad.volumeDb || 0) === db, action: () => {
        pad.volumeDb = db;
        changed();
      } })) },
    { label: 'Colour', submenu: PAD_COLORS.map((c, i) => ({ label: ['Violet', 'Pink', 'Amber', 'Mint', 'Sky', 'Orange', 'Orchid', 'Slate'][i], checked: pad.color === c, action: () => {
        pad.color = c;
        changed();
      } })) },
    { label: pad.hotkey ? `Hotkey: ${keyLabel(pad.hotkey)}…` : 'Set hotkey…', action: () => listenForPadKey(pad.id) },
    pad.hotkey ? { label: 'Clear hotkey', action: () => {
        pad.hotkey = '';
        changed();
      } } : null,
    '-',
    { label: 'Move left', disabled: sb.pads.indexOf(pad) === 0, action: () => {
        const i = sb.pads.indexOf(pad);
        sb.pads.splice(i - 1, 0, ...sb.pads.splice(i, 1));
        changed();
      } },
    { label: 'Move right', disabled: sb.pads.indexOf(pad) === sb.pads.length - 1, action: () => {
        const i = sb.pads.indexOf(pad);
        sb.pads.splice(i + 1, 0, ...sb.pads.splice(i, 1));
        changed();
      } },
    { label: 'Remove pad', danger: true, action: () => {
        sb.pads.splice(sb.pads.indexOf(pad), 1);
        changed();
      } },
  ]);
}

function renamePad(pad) {
  const name = document.querySelector(`.pad[data-id="${pad.id}"] .pad-name`);
  if (!name) return;
  const input = document.createElement('input');
  input.className = 'pad-rename';
  input.value = pad.name;
  input.maxLength = 32;
  name.replaceWith(input);
  input.focus();
  input.select();
  input.addEventListener('click', (e) => e.stopPropagation());
  const done = (keep) => {
    if (keep && input.value.trim()) pad.name = input.value.trim();
    saveSoon();
    renderSoundboard();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') done(true);
    if (e.key === 'Escape') done(false);
  });
  input.addEventListener('blur', () => done(true));
}

function listenForPadKey(id) {
  padListening = id;
  renderSoundboard();
}
document.addEventListener('keydown', (e) => {
  if (!padListening) return;
  e.preventDefault();
  e.stopPropagation();
  const sb = state.collection.soundboard;
  const id = padListening;
  let accel = null;
  if (e.key === 'Escape') {
    padListening = null;
    renderSoundboard();
    return;
  }
  if (e.key !== 'Backspace' && e.key !== 'Delete') {
    accel = accelFromEvent(e);
    if (!accel) return; // a lone modifier: keep listening
    if (isTypingKey(accel)) {
      showMessage(TYPING_KEY_NOTE(accel), 'error');
      return; // keep listening for a better key
    }
  }
  padListening = null;
  if (id === '*stop') sb.stopKey = accel || '';
  else {
    const pad = sb.pads.find((p) => p.id === id);
    if (pad) pad.hotkey = accel || '';
  }
  saveSoon();
  syncHotkeys();
  renderSoundboard();
}, true);

// Drop sound files on the soundboard to make pads.
$('soundboard').addEventListener('dragover', (e) => {
  if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) {
    e.preventDefault();
    e.stopPropagation();
    $('soundboard').classList.add('drop');
  }
});
$('soundboard').addEventListener('dragleave', () => $('soundboard').classList.remove('drop'));
$('soundboard').addEventListener('drop', (e) => {
  e.preventDefault();
  e.stopPropagation();
  $('soundboard').classList.remove('drop');
  const files = [...e.dataTransfer.files].map((f) => window.studio.pathForFile?.(f) || f.path).filter((f) => f && SOUND_EXT.test(f));
  if (files.length) addPads(files);
  else showMessage('Drop audio files (mp3, wav, ogg, flac, m4a…) to make pads.');
});

// --- Audio monitoring (hear a strip on the monitoring device, like OBS) -------------------------

const MONITOR_MODES = [
  ['off', 'Monitor off'],
  ['both', 'Monitor and output'],
  ['only', 'Monitor only (not streamed or recorded)'],
];
const monitorTitle = (mode = 'off') =>
  mode === 'both'
    ? 'Monitoring: you hear this, and it goes to the stream/recording'
    : mode === 'only'
      ? 'Monitor only: you hear this; it is NOT streamed or recorded'
      : 'Monitor: hear this strip on your monitoring device';
const monitorDeviceName = () => state.collection.monitorDevice || '';

/** Right under a strip's headphone button: pick how it's monitored. */
function wireMonitorButton(strip, a, commit) {
  const btn = strip.querySelector('[data-act="monitor"]');
  if (!btn) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = btn.getBoundingClientRect();
    showContextMenu(r.left, r.bottom + 4, [
      ...MONITOR_MODES.map(([mode, label]) => ({
        label,
        checked: (a.monitor || 'off') === mode,
        action: () => {
          a.monitor = mode;
          commit();
          renderMixer();
          if (mode !== 'off' && !state.monitorHintShown) {
            state.monitorHintShown = true;
            showMessage(`You'll hear it on ${monitorDeviceName() || 'Windows’ default playback device'}. Change that with the headphones button at the top of the Audio Mixer.`);
          }
        },
      })),
      '-',
      { label: `Heard on: ${monitorDeviceName() || 'Default playback device'}`, action: () => openMonitorDeviceMenu(r.left, r.bottom + 4) },
    ]);
  });
}

function openMonitorDeviceMenu(x, y) {
  const current = monitorDeviceName();
  const outputs = (state.audioDevices?.outputs || []).map((d) => d.name);
  if (current && !outputs.includes(current)) outputs.unshift(current);
  const pick = (name) => {
    state.collection.monitorDevice = name;
    pushAudio();
    saveSoon();
  };
  showContextMenu(x, y, [
    { label: 'Hear monitored audio on:', disabled: true },
    { label: 'Default playback device', checked: !current, action: () => pick('') },
    ...outputs.map((name) => ({ label: name, checked: name === current, action: () => pick(name) })),
  ]);
}
$('monitorDeviceBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  openMonitorDeviceMenu(r.left - 180, r.bottom + 4);
});

const KIND_ICONS = {
  input: '<svg viewBox="0 0 16 16"><rect x="5.5" y="1.5" width="5" height="8" rx="2.5"/><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2"/></svg>',
  output: '<svg viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="8.5" rx="1.5"/><path d="M5.5 14h5M8 11v3"/></svg>',
  app: '<svg viewBox="0 0 16 16"><rect x="2" y="2" width="5" height="5" rx="1.2"/><rect x="9" y="2" width="5" height="5" rx="1.2"/><rect x="2" y="9" width="5" height="5" rx="1.2"/><rect x="9" y="9" width="5" height="5" rx="1.2"/></svg>',
  tone: '<svg viewBox="0 0 16 16"><path d="M1.5 8h2l2-5 3 10 2-5h4"/></svg>',
  soundboard: '<svg viewBox="0 0 16 16"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><circle cx="11.5" cy="11.5" r="2.5"/></svg>',
  media: '<svg viewBox="0 0 16 16"><rect x="1.5" y="3" width="13" height="10" rx="1.5"/><path d="M6.5 6v4l3.5-2z"/></svg>',
};

/** dB marks beside the meters, placed where the meter shows that level. */
const SCALE_MARKS = [0, -12, -24, -48];

/** One console channel. Behaviour is wired by the renderers. */
function channelHtml({ kind, device = false, tag = false, fx = false, fxTitle = '', monitor = 'off', muted = false, more = false, sync = 0 }) {
  const scale = SCALE_MARKS.filter((d) => d <= VOL_MAX_DB && d >= VOL_MIN_DB)
    .map((d) => `<span data-pos="${(meterPos(10 ** (d / 20)) * 100).toFixed(1)}">${d > 0 ? `+${d}` : d}</span>`)
    .join('');
  const meterCh = '<div class="meter-ch"><div class="meter-fill"></div><div class="meter-hold"></div></div>';
  return `
    <div class="ch-top">
      <span class="ch-icon">${KIND_ICONS[kind] || KIND_ICONS.input}</span>
      ${device ? '<select class="ch-device" title="Device"></select>' : ''}
      ${tag ? '<div class="strip-tag"></div>' : ''}
      ${more ? '<button class="ch-more" data-act="more" title="More">⋯</button>' : ''}
    </div>
    <div class="strip-name"><span class="name"></span></div>
    ${sync ? `<div class="ch-sync-row"><span class="ch-sync" title="Sync offset: this sound is delayed ${sync} ms">⏱ ${sync} ms</span></div>` : ''}
    <div class="ch-body">
      <div class="ch-scale">${scale}</div>
      <div class="meter v">${meterCh}${meterCh}</div>
      <input type="range" class="ch-fader" min="${VOL_MIN_DB}" max="${VOL_MAX_DB}" step="0.5" title="Volume (double-click for 0 dB)" />
      <div class="ch-duck" hidden></div>
    </div>
    <div class="strip-db"></div>
    <div class="ch-btns">
      <button class="ch-btn mute${muted ? ' on' : ''}" data-act="mute" title="${muted ? 'Unmute' : 'Mute'}">M</button>
      <button class="ch-btn monitor-btn${(monitor || 'off') !== 'off' ? ' on' : ''}" data-act="monitor" title="${monitorTitle(monitor)}">${ICONS.headphones}</button>
      ${kind === 'media' ? '' : `<button class="ch-btn fx${fx ? ' on' : ''}" data-act="filters" title="${fxTitle}">FX</button>`}
    </div>
    <div class="strip-tracks"></div>
    <div class="strip-error" hidden></div>
    <div class="strip-paused" hidden>Paused <button class="link-btn">Resume</button></div>`;
}

function renderMixer() {
  const wrap = $('strips');
  wrap.innerHTML = '';
  meters.clear();
  const live = programScene();
  for (const a of state.collection.audio) {
    // Fader and mute show (and set) the live scene's own level when it has one.
    const L = levelOf(a);
    const sceneLevel = L !== a;
    const strip = document.createElement('div');
    strip.className = `strip ch kind-${a.kind}${L.muted ? ' is-muted' : ''}${a.duck?.enabled ? ' has-duck' : ''}${sceneLevel ? ' scene-level' : ''}`;
    strip.dataset.id = a.id;
    strip.innerHTML = channelHtml({
      kind: a.kind,
      device: !['soundboard', 'tone'].includes(a.kind),
      fx: filtersOn(a),
      fxTitle: `Voice & filters${filtersOn(a) ? ` (${filtersSummary(a)})` : ''}`,
      monitor: a.monitor,
      muted: L.muted,
      more: true,
      sync: Math.round(Number(a.syncOffsetMs) || 0),
    });
    const audioKey = `audio:${a.kind}:${a.device || ''}`;
    if (state.pausedAudio?.has(a.id) || isPausedKey(audioKey)) {
      const paused = strip.querySelector('.strip-paused');
      paused.hidden = false;
      paused.title = isPausedKey(audioKey) ? 'Metrr closed while starting this last time' : 'Paused because Metrr closed unexpectedly last time';
      paused.querySelector('button').addEventListener('click', () => {
        state.pausedAudio.delete(a.id);
        state.pausedKeys?.delete(audioKey);
        audioChanged();
        renderMixer();
      });
    }

    const nameEl = strip.querySelector('.name');
    nameEl.textContent = a.name;
    strip.querySelector('.strip-name').title = `${a.name} · ${
      a.kind === 'input' ? 'Audio input' : a.kind === 'app' ? 'One app’s sound (♪ = playing now)' : 'Audio output (what this device plays)'
    }`;
    strip.querySelector('.strip-name').addEventListener('dblclick', () =>
      startRename(strip.querySelector('.strip-name'), a.name, (name) => {
        if (name) a.name = name;
        audioChanged();
      }),
    );

    const sel = strip.querySelector('select.ch-device') || document.createElement('select');
    for (const o of a.kind === 'soundboard' || a.kind === 'tone' ? [] : deviceOptions(a)) {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      sel.appendChild(opt);
    }
    sel.value = a.device;
    sel.addEventListener('focus', refreshAudioDevices, { once: true });
    sel.title = a.kind === 'app' ? 'App' : 'Device';
    sel.addEventListener('change', () => {
      const old = a.device;
      a.device = sel.value;
      // An app strip still called "App Audio N" (or after the old app) takes the new app's name.
      if (a.kind === 'app' && a.device && (/^App Audio( \d+)?$/.test(a.name) || a.name === appLabel(old || ''))) {
        a.name = appLabel(a.device);
        audioChanged();
        return;
      }
      audioChanged({ render: false });
    });

    const db = strip.querySelector('.strip-db');
    const slider = strip.querySelector('input[type="range"]');
    slider.value = String(L.volumeDb);
    db.textContent = fmtDb(L.volumeDb);
    if (sceneLevel) {
      db.title = `Level for “${live.name}” (Scene audio). Normal: ${a.muted ? 'muted' : fmtDb(a.volumeDb)}`;
      db.classList.add('scene');
    }
    slider.addEventListener('input', () => {
      L.volumeDb = Number(slider.value);
      db.textContent = fmtDb(L.volumeDb);
      audioChanged({ render: false });
    });
    slider.addEventListener('dblclick', () => {
      L.volumeDb = 0;
      slider.value = '0';
      db.textContent = fmtDb(0);
      audioChanged({ render: false });
    });

    const tracksEl = strip.querySelector('.strip-tracks');
    if (typeof a.tracks !== 'number') a.tracks = 1;
    for (let t = 0; t < 6; t++) {
      const b = document.createElement('button');
      b.className = `track-toggle${a.tracks & (1 << t) ? ' on' : ''}`;
      b.textContent = String(t + 1);
      b.title = `Send to track ${t + 1}`;
      b.addEventListener('click', () => {
        a.tracks ^= 1 << t;
        b.classList.toggle('on', Boolean(a.tracks & (1 << t)));
        audioChanged({ render: false });
      });
      tracksEl.appendChild(b);
    }

    wireMonitorButton(strip, a, () => audioChanged({ render: false }));
    strip.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'mute') {
        L.muted = !L.muted;
        audioChanged();
      } else if (act === 'filters') {
        openFilters(a);
      } else if (act === 'more') {
        const r = e.target.closest('[data-act]').getBoundingClientRect();
        showContextMenu(r.left, r.bottom + 4, [
          { label: 'Voice & filters…', action: () => openFilters(a) },
          { label: a.duck?.enabled ? 'Ducking (on)…' : 'Ducking…', action: () => openFilters(a, 'duck') },
          { label: a.syncOffsetMs ? `Sync offset (${a.syncOffsetMs} ms)…` : 'Sync offset…', action: () => openFilters(a, 'sync') },
          { label: a.sceneLevels ? 'Scene audio (set)…' : 'Scene audio…', action: () => openSceneAudio(a) },
          '-',
          { label: 'Rename', action: () => startRename(strip.querySelector('.strip-name'), a.name, (name) => { if (name) a.name = name; audioChanged(); }) },
          { label: 'Remove', danger: true, action: () => {
            if (!confirm(`Remove "${a.name}" from the mixer?`)) return;
            state.collection.audio = state.collection.audio.filter((x) => x !== a);
            audioChanged();
          } },
        ]);
      } else if (act === 'remove') {
        if (!confirm(`Remove "${a.name}" from the mixer?`)) return;
        state.collection.audio = state.collection.audio.filter((x) => x !== a);
        audioChanged();
      }
    });

    wrap.appendChild(strip);
    meters.set(a.id, {
      strip,
      duckEl: strip.querySelector('.ch-duck'),
      fills: [...strip.querySelectorAll('.meter-fill')],
      holds: [...strip.querySelectorAll('.meter-hold')],
      errorEl: strip.querySelector('.strip-error'),
      level: [0, 0],
      hold: [0, 0],
      holdAt: [0, 0],
    });
  }

  // Video/audio files in the current scene: their sound is its own strip, tied to the item.
  state.mediaStripKey = mediaStripKey();
  for (const item of mediaItems()) {
    const a = itemAudio(item);
    const strip = document.createElement('div');
    const inProgram = flattenItems(programScene().items, '', 0, new Set([programScene().id])).some((i) => i.id === item.id);
    const live = inProgram && item.visible;
    strip.className = `strip ch kind-media media-strip${a.muted ? ' is-muted' : ''}${live ? '' : ' is-idle'}`;
    strip.dataset.id = item.id;
    strip.innerHTML = channelHtml({ kind: 'media', tag: true, monitor: a.monitor, muted: a.muted });
    strip.querySelector('.name').textContent = item.name;
    strip.querySelector('.strip-name').title = `${item.name} · audio from this file (source in this scene)`;
    strip.querySelector('.strip-tag').textContent = !inProgram ? 'Media · Preview only' : item.visible ? 'Media' : 'Media · hidden';
    strip.querySelector('.strip-name').addEventListener('click', () => {
      state.selectedId = statusKey(item.id);
      changed({ props: true });
    });

    const db = strip.querySelector('.strip-db');
    const slider = strip.querySelector('input[type="range"]');
    slider.value = String(a.volumeDb);
    db.textContent = fmtDb(a.volumeDb);
    const commit = () => {
      pushScene();
      saveSoon();
      if (selectedItem() === item) renderProps();
    };
    slider.addEventListener('input', () => {
      a.volumeDb = Number(slider.value);
      db.textContent = fmtDb(a.volumeDb);
      commit();
    });
    slider.addEventListener('dblclick', () => {
      a.volumeDb = 0;
      slider.value = '0';
      db.textContent = fmtDb(0);
      commit();
    });
    const tracksEl = strip.querySelector('.strip-tracks');
    for (let t = 0; t < 6; t++) {
      const b = document.createElement('button');
      b.className = `track-toggle${a.tracks & (1 << t) ? ' on' : ''}`;
      b.textContent = String(t + 1);
      b.title = `Send to track ${t + 1}`;
      b.addEventListener('click', () => {
        a.tracks ^= 1 << t;
        b.classList.toggle('on', Boolean(a.tracks & (1 << t)));
        commit();
      });
      tracksEl.appendChild(b);
    }
    strip.querySelector('[data-act="mute"]').addEventListener('click', () => {
      a.muted = !a.muted;
      commit();
      renderMixer();
    });
    wireMonitorButton(strip, a, commit);

    wrap.appendChild(strip);
    meters.set(item.id, {
      strip,
      duckEl: strip.querySelector('.ch-duck'),
      fills: [...strip.querySelectorAll('.meter-fill')],
      holds: [...strip.querySelectorAll('.meter-hold')],
      errorEl: strip.querySelector('.strip-error'),
      level: [0, 0],
      hold: [0, 0],
      holdAt: [0, 0],
      media: true,
    });
  }
  // dB marks: placed from script (the page's security policy blocks inline style attributes).
  for (const mark of wrap.querySelectorAll('.ch-scale span[data-pos]')) mark.style.bottom = `${mark.dataset.pos}%`;
}

/** Keep a media strip in step when the same controls change in Properties. */
function syncMediaStrip(item) {
  const m = meters.get(item.id);
  if (!m) return;
  const a = itemAudio(item);
  m.strip.querySelector('input[type="range"]').value = String(a.volumeDb);
  m.strip.querySelector('.strip-db').textContent = fmtDb(a.volumeDb);
  m.strip.classList.toggle('is-muted', a.muted);
  const mute = m.strip.querySelector('[data-act="mute"]');
  mute.innerHTML = a.muted ? ICONS.mute : ICONS.speaker;
  mute.classList.toggle('muted', a.muted);
  m.strip.querySelectorAll('.track-toggle').forEach((b, t) => b.classList.toggle('on', Boolean(a.tracks & (1 << t))));
}

// --- Filters ------------------------------------------------------------------

const defaultFilters = () => ({
  gainDb: 0,
  suppress: false,
  gate: { enabled: false, thresholdDb: -40, attackMs: 5, holdMs: 200, releaseMs: 150 },
  compressor: { enabled: false, thresholdDb: -18, ratio: 4, attackMs: 6, releaseMs: 60, makeupDb: 0 },
  eq: { enabled: false, lowCutHz: 80, lowDb: 0, midDb: 0, highDb: 0 },
  deesser: { enabled: false, thresholdDb: -30, maxReductionDb: 8 },
  limiter: { enabled: false, ceilingDb: -1, releaseMs: 80 },
  preset: '',
});

/** One-click voice chains (tuned for a typical dynamic or condenser mic at speaking distance). */
const VOICE_PRESETS = {
  broadcast: {
    suppress: true,
    gate: { enabled: true, thresholdDb: -45, holdMs: 200, releaseMs: 150 },
    eq: { enabled: true, lowCutHz: 90, lowDb: 2, midDb: 3, highDb: 2 },
    compressor: { enabled: true, thresholdDb: -20, ratio: 4, attackMs: 5, releaseMs: 80, makeupDb: 6 },
    deesser: { enabled: true, thresholdDb: -28, maxReductionDb: 8 },
    limiter: { enabled: true, ceilingDb: -1 },
  },
  warm: {
    suppress: true,
    gate: { enabled: true, thresholdDb: -50, holdMs: 250, releaseMs: 200 },
    eq: { enabled: true, lowCutHz: 70, lowDb: 4, midDb: 1, highDb: -1 },
    compressor: { enabled: true, thresholdDb: -22, ratio: 3, attackMs: 8, releaseMs: 100, makeupDb: 5 },
    deesser: { enabled: true, thresholdDb: -30, maxReductionDb: 6 },
    limiter: { enabled: true, ceilingDb: -1 },
  },
  bright: {
    suppress: true,
    gate: { enabled: true, thresholdDb: -45, holdMs: 200, releaseMs: 150 },
    eq: { enabled: true, lowCutHz: 110, lowDb: -2, midDb: 4, highDb: 4 },
    compressor: { enabled: true, thresholdDb: -18, ratio: 3.5, attackMs: 4, releaseMs: 70, makeupDb: 4 },
    deesser: { enabled: true, thresholdDb: -26, maxReductionDb: 10 },
    limiter: { enabled: true, ceilingDb: -1 },
  },
  noisy: {
    suppress: true,
    gate: { enabled: true, thresholdDb: -38, holdMs: 250, releaseMs: 120 },
    eq: { enabled: true, lowCutHz: 120, lowDb: 0, midDb: 3, highDb: 1 },
    compressor: { enabled: true, thresholdDb: -20, ratio: 4, attackMs: 5, releaseMs: 80, makeupDb: 6 },
    deesser: { enabled: true, thresholdDb: -28, maxReductionDb: 8 },
    limiter: { enabled: true, ceilingDb: -1 },
  },
  gentle: {
    suppress: false,
    gate: { enabled: false },
    eq: { enabled: true, lowCutHz: 80, lowDb: 0, midDb: 1, highDb: 0 },
    compressor: { enabled: true, thresholdDb: -24, ratio: 2, attackMs: 10, releaseMs: 120, makeupDb: 3 },
    deesser: { enabled: false },
    limiter: { enabled: true, ceilingDb: -1 },
  },
};

function applyVoicePreset(a, name) {
  const d = defaultFilters();
  const p = VOICE_PRESETS[name];
  const keepGain = a.filters?.gainDb ?? 0;
  const keepVst = a.filters?.vst || []; // presets are Metrr's own filters; the plugins stay
  if (!p) {
    a.filters = { ...d, gainDb: keepGain, vst: keepVst };
    return;
  }
  a.filters = {
    ...d,
    gainDb: keepGain,
    suppress: p.suppress,
    gate: { ...d.gate, ...p.gate },
    compressor: { ...d.compressor, ...p.compressor },
    eq: { ...d.eq, ...p.eq },
    deesser: { ...d.deesser, ...p.deesser },
    limiter: { ...d.limiter, ...p.limiter },
    vst: keepVst,
    preset: name,
  };
}

const filtersOf = (a) => {
  const d = defaultFilters();
  const f = (a.filters ||= d);
  f.gate = { ...d.gate, ...(f.gate || {}) };
  f.compressor = { ...d.compressor, ...(f.compressor || {}) };
  f.eq = { ...d.eq, ...(f.eq || {}) };
  f.deesser = { ...d.deesser, ...(f.deesser || {}) };
  f.limiter = { ...d.limiter, ...(f.limiter || {}) };
  f.gainDb ??= 0;
  return f;
};
const filtersOn = (a) =>
  Boolean(a.filters && (a.filters.gainDb || a.filters.suppress || a.filters.gate?.enabled || a.filters.compressor?.enabled || a.filters.eq?.enabled || a.filters.deesser?.enabled || a.filters.limiter?.enabled || a.filters.vst?.some((p) => p.enabled !== false)));
const PRESET_NAMES = { broadcast: 'Broadcast voice', warm: 'Warm & close', bright: 'Bright & clear', noisy: 'Noisy room', gentle: 'Gentle' };
const filtersSummary = (a) =>
  a.filters.preset && PRESET_NAMES[a.filters.preset]
    ? PRESET_NAMES[a.filters.preset]
    : [
        a.filters.gainDb ? `gain ${fmtDb(a.filters.gainDb)}` : '',
        a.filters.suppress ? 'noise suppression' : '',
        a.filters.gate?.enabled ? 'gate' : '',
        a.filters.eq?.enabled ? 'EQ' : '',
        a.filters.compressor?.enabled ? 'compressor' : '',
        a.filters.deesser?.enabled ? 'de-esser' : '',
        a.filters.limiter?.enabled ? 'limiter' : '',
        ...(a.filters.vst || []).filter((p) => p.enabled !== false).map((p) => p.name || 'VST3'),
      ]
        .filter(Boolean)
        .join(', ');

function renderFilters() {
  const a = state.collection.audio.find((x) => x.id === state.fxId);
  if (!a) return;
  const f = filtersOf(a);
  $('fName').textContent = a.name;
  if (document.activeElement !== $('fSyncNum')) $('fSyncNum').value = String(a.syncOffsetMs || 0);
  $('fSync').value = String(a.syncOffsetMs || 0);
  $('fGain').value = String(f.gainDb);
  $('fGainVal').textContent = fmtDb(f.gainDb);
  $('fSuppress').checked = f.suppress;
  $('fGate').checked = f.gate.enabled;
  $('fGateParams').hidden = !f.gate.enabled;
  $('fGateThr').value = String(f.gate.thresholdDb);
  $('fGateThrVal').textContent = `${f.gate.thresholdDb} dB`;
  $('fGateHold').value = String(f.gate.holdMs);
  $('fGateRelease').value = String(f.gate.releaseMs);
  $('fComp').checked = f.compressor.enabled;
  $('fCompParams').hidden = !f.compressor.enabled;
  $('fCompThr').value = String(f.compressor.thresholdDb);
  $('fCompThrVal').textContent = `${f.compressor.thresholdDb} dB`;
  $('fCompRatio').value = String(f.compressor.ratio);
  $('fCompMakeup').value = String(f.compressor.makeupDb);
  $('fCompAttack').value = String(f.compressor.attackMs);
  $('fCompRelease').value = String(f.compressor.releaseMs);
  $('fEq').checked = f.eq.enabled;
  $('fEqParams').hidden = !f.eq.enabled;
  $('fEqCut').value = String(f.eq.lowCutHz);
  $('fEqCutVal').textContent = f.eq.lowCutHz > 0 ? `${f.eq.lowCutHz} Hz` : 'off';
  for (const [id, key] of [['fEqLow', 'lowDb'], ['fEqMid', 'midDb'], ['fEqHigh', 'highDb']]) {
    $(id).value = String(f.eq[key]);
    $(`${id}Val`).textContent = `${f.eq[key] > 0 ? '+' : ''}${f.eq[key]} dB`;
  }
  $('fDeess').checked = f.deesser.enabled;
  $('fDeessParams').hidden = !f.deesser.enabled;
  $('fDeessThr').value = String(f.deesser.thresholdDb);
  $('fDeessThrVal').textContent = `${f.deesser.thresholdDb} dB`;
  $('fDeessMax').value = String(f.deesser.maxReductionDb);
  $('fDeessMaxVal').textContent = `−${f.deesser.maxReductionDb} dB`;
  $('fLimit').checked = f.limiter.enabled;
  $('fLimitParams').hidden = !f.limiter.enabled;
  $('fLimitCeil').value = String(f.limiter.ceilingDb);
  $('fLimitVal').textContent = `${f.limiter.ceilingDb} dB`;
  for (const b of $('fPresets').querySelectorAll('[data-preset]')) {
    b.classList.toggle('on', (f.preset || (filtersOn(a) ? '' : 'off')) === b.dataset.preset);
  }
  // Ducking
  const duck = duckOf(a);
  $('fDuck').checked = duck.enabled;
  $('fDuckParams').hidden = !duck.enabled;
  const under = $('fDuckUnder');
  under.innerHTML = '';
  for (const o of state.collection.audio.filter((x) => x !== a)) {
    const lab = document.createElement('label');
    lab.className = `duck-chip${duck.under.includes(o.id) ? ' on' : ''}`;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = duck.under.includes(o.id);
    cb.addEventListener('change', () => {
      duck.under = cb.checked ? [...new Set([...duck.under, o.id])] : duck.under.filter((x) => x !== o.id);
      audioChanged({ render: false });
      renderFilters();
    });
    lab.append(cb, o.name);
    under.appendChild(lab);
  }
  $('fDuckAmt').value = String(duck.amountDb);
  $('fDuckAmtVal').textContent = `${duck.amountDb} dB`;
  $('fDuckThr').value = String(duck.thresholdDb);
  $('fDuckThrVal').textContent = `${duck.thresholdDb} dB`;
  $('fDuckRel').value = String(duck.releaseMs);
  $('fDuckRelVal').textContent = `${(duck.releaseMs / 1000).toFixed(2)} s`;
  renderVst();
}

// --- VST3 plugins (0.23) ----------------------------------------------------------------------------
// a.filters.vst = [{ id, path, name, enabled, state }]: the engine loads each one in a helper and runs
// them after Metrr's own filters. `state` is the plugin's saved settings, refreshed whenever its window
// changes them (main polls and sends vst:state).
const vst = { installed: null, status: new Map(), open: new Set(), params: new Map() };

const vstOf = (a) => (filtersOf(a).vst = Array.isArray(a.filters.vst) ? a.filters.vst : []);
const fxStrip = () => state.collection.audio.find((x) => x.id === state.fxId);

async function vstLoadInstalled(force = false) {
  if (vst.installed && !force) return vst.installed;
  try {
    vst.installed = await window.studio.vstList();
  } catch (err) {
    vst.installed = [];
    showMessage(`Couldn't look for VST3 plugins: ${err.message}`, 'error');
  }
  const pick = $('fVstPick');
  pick.innerHTML = '';
  pick.append(new Option(vst.installed.length ? 'Add a plugin…' : 'No VST3 plugins found', ''));
  for (const p of vst.installed) pick.append(new Option(p.vendor ? `${p.name} — ${p.vendor}` : p.name, p.path));
  return vst.installed;
}

function vstChanged() {
  audioChanged({ render: false });
  renderVst();
}

function renderVst() {
  const a = fxStrip();
  const box = $('fVstList');
  if (!a || !box) return;
  const list = vstOf(a);
  box.innerHTML = '';
  list.forEach((p, i) => {
    const st = vst.status.get(p.id);
    const row = document.createElement('div');
    row.className = 'vst-row';
    const top = document.createElement('div');
    top.className = 'vst-top';
    const on = document.createElement('input');
    on.type = 'checkbox';
    on.checked = p.enabled !== false;
    on.title = 'On / off (off unloads it; its settings are kept)';
    on.addEventListener('change', async () => {
      if (!on.checked) await vstSaveState(p); // keep what was set in its window just now
      p.enabled = on.checked;
      vstChanged();
    });
    const name = document.createElement('span');
    name.className = 'vst-name';
    name.textContent = p.name || p.path.split(/[\\/]/).pop();
    name.title = p.path;
    const info = document.createElement('span');
    info.className = 'vst-state';
    if (p.enabled === false) info.textContent = 'off';
    else if (st?.error) {
      info.textContent = st.error;
      info.classList.add('err');
    } else info.textContent = st?.ready ? (st.latency ? `${((st.latency / 48000) * 1000).toFixed(1)} ms` : 'running') : 'loading…';
    const btn = (label, title, fn, disabled = false) => {
      const b = document.createElement('button');
      b.className = 'btn small';
      b.textContent = label;
      b.title = title;
      b.disabled = disabled;
      b.addEventListener('click', fn);
      return b;
    };
    const ready = p.enabled !== false && st?.ready;
    top.append(
      on,
      name,
      info,
      btn('▲', 'Earlier in the chain', () => {
        [list[i - 1], list[i]] = [list[i], list[i - 1]];
        vstChanged();
      }, i === 0),
      btn('▼', 'Later in the chain', () => {
        [list[i + 1], list[i]] = [list[i], list[i + 1]];
        vstChanged();
      }, i === list.length - 1),
      btn('Window', "Open the plugin's own window", () => window.studio.vstOpen(p.id).catch((err) => showMessage(err.message, 'error')), !ready || st?.hasEditor === false),
      btn(vst.open.has(p.id) ? 'Hide' : 'Controls', 'Simple sliders for its parameters', () => {
        if (vst.open.has(p.id)) vst.open.delete(p.id);
        else vst.open.add(p.id);
        renderVst();
      }, !ready),
      btn('✕', 'Remove', () => {
        list.splice(i, 1);
        vst.open.delete(p.id);
        vstChanged();
      }),
    );
    row.append(top);
    if (ready && vst.open.has(p.id)) row.append(vstParamsBox(p));
    box.append(row);
  });
}

function vstParamsBox(p) {
  const grid = document.createElement('div');
  grid.className = 'vst-params';
  grid.textContent = 'Loading…';
  window.studio
    .vstParams(p.id)
    .then((params) => {
      grid.textContent = '';
      const shown = params.slice(0, 64);
      if (!shown.length) grid.textContent = 'This plugin has no parameters to show here; use its window.';
      for (const prm of shown) {
        const label = document.createElement('span');
        label.textContent = prm.name;
        label.title = prm.name;
        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = '0';
        slider.max = '1';
        slider.step = prm.steps > 0 ? String(1 / prm.steps) : '0.001';
        slider.value = String(prm.value);
        const val = document.createElement('span');
        val.className = 'pv';
        val.textContent = prm.display;
        let busy = false;
        slider.addEventListener('input', async () => {
          if (busy) return;
          busy = true;
          try {
            await window.studio.vstSetParam(p.id, prm.id, Number(slider.value));
            const now = (await window.studio.vstParams(p.id)).find((x) => x.id === prm.id);
            if (now) val.textContent = now.display;
          } catch (err) {
            val.textContent = '—';
          }
          busy = false;
        });
        slider.addEventListener('change', () => vstSaveState(p).then(() => audioChanged({ render: false })));
        grid.append(label, slider, val);
      }
    })
    .catch((err) => (grid.textContent = err.message));
  return grid;
}

async function vstSaveState(p) {
  try {
    const st = await window.studio.vstState(p.id);
    if (typeof st === 'string' && st) p.state = st;
  } catch {
    /* not loaded */
  }
}

$('fVstPick').addEventListener('focus', () => vstLoadInstalled());
$('fVstPick').addEventListener('mousedown', () => vstLoadInstalled());
$('fVstPick').addEventListener('change', () => {
  const a = fxStrip();
  const path = $('fVstPick').value;
  $('fVstPick').value = '';
  if (!a || !path) return;
  const found = (vst.installed || []).find((x) => x.path === path);
  vstOf(a).push({ id: uid(), path, name: found?.name || '', enabled: true, state: '' });
  vstChanged();
});
$('fVstRescan').addEventListener('click', () => vstLoadInstalled(true));
$('fVstFolder').addEventListener('click', async () => {
  if (await window.studio.vstAddFolder()) vstLoadInstalled(true);
});
window.studio.onVstStatus((list) => {
  const before = JSON.stringify([...vst.status.values()].map((s) => [s.id, s.ready, s.error, s.latency]));
  vst.status = new Map(list.map((s) => [s.id, s]));
  const after = JSON.stringify(list.map((s) => [s.id, s.ready, s.error, s.latency]));
  if (before !== after && state.fxId) renderVst();
});
window.studio.onVstState(({ id, state: saved }) => {
  // Its window changed something: keep it with the strip so it comes back next time.
  for (const a of state.collection.audio) {
    const p = (a.filters?.vst || []).find((x) => x.id === id);
    if (p && saved && p.state !== saved) {
      p.state = saved;
      audioChanged({ render: false });
    }
  }
});

const defaultDuck = () => ({ enabled: false, under: [], amountDb: 12, thresholdDb: -40, attackMs: 60, releaseMs: 700 });
function duckOf(a) {
  a.duck = { ...defaultDuck(), ...(a.duck || {}) };
  return a.duck;
}

function openFilters(a, section = '') {
  state.fxId = a.id;
  filtersOf(a);
  $('filtersModal').hidden = false;
  if (section === 'duck') {
    // Turning ducking on from the strip menu: start with the mics checked as triggers.
    const duck = duckOf(a);
    if (!duck.enabled && !duck.under.length) duck.under = state.collection.audio.filter((x) => x !== a && x.kind === 'input').map((x) => x.id);
    requestAnimationFrame(() => $('fDuckSection').scrollIntoView({ block: 'center', behavior: 'smooth' }));
  }
  if (section === 'sync') requestAnimationFrame(() => $('fSyncSection').scrollIntoView({ block: 'center', behavior: 'smooth' }));
  state.fxMeter = { fills: [...$('fMeter').querySelectorAll('.meter-fill')], level: [0, 0] };
  for (const h of $('fMeter').querySelectorAll('.meter-hold')) h.style.opacity = '0';
  renderFilters();
}

function closeFilters() {
  $('filtersModal').hidden = true;
  state.fxId = null;
  state.fxMeter = null;
  renderMixer(); // refresh the strip's filter indicator
}

/** Bind a filters control: `read` turns the element into a patch applied to the strip's filters. */
function fxControl(id, apply, event = 'input') {
  $(id).addEventListener(event, () => {
    const a = state.collection.audio.find((x) => x.id === state.fxId);
    if (!a) return;
    const f = filtersOf(a);
    if (apply(f, $(id)) === false) return;
    f.preset = ''; // hand-tuned now
    audioChanged({ render: false });
    renderFilters();
  });
}
const num = (el, min, max) => {
  const v = Number(el.value);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : null;
};
fxControl('fGain', (f, el) => void (f.gainDb = Number(el.value)));
$('fGain').addEventListener('dblclick', () => {
  $('fGain').value = '0';
  $('fGain').dispatchEvent(new Event('input'));
});
fxControl('fSuppress', (f, el) => void (f.suppress = el.checked), 'change');
fxControl('fGate', (f, el) => void (f.gate.enabled = el.checked), 'change');
fxControl('fGateThr', (f, el) => void (f.gate.thresholdDb = Number(el.value)));
fxControl('fGateHold', (f, el) => (num(el, 0, 2000) ?? false) !== false && void (f.gate.holdMs = num(el, 0, 2000)), 'change');
fxControl('fGateRelease', (f, el) => (num(el, 1, 2000) ?? false) !== false && void (f.gate.releaseMs = num(el, 1, 2000)), 'change');
fxControl('fComp', (f, el) => void (f.compressor.enabled = el.checked), 'change');
fxControl('fCompThr', (f, el) => void (f.compressor.thresholdDb = Number(el.value)));
fxControl('fCompRatio', (f, el) => (num(el, 1, 20) ?? false) !== false && void (f.compressor.ratio = num(el, 1, 20)), 'change');
fxControl('fCompMakeup', (f, el) => (num(el, 0, 24) ?? false) !== false && void (f.compressor.makeupDb = num(el, 0, 24)), 'change');
fxControl('fCompAttack', (f, el) => (num(el, 0.1, 200) ?? false) !== false && void (f.compressor.attackMs = num(el, 0.1, 200)), 'change');
fxControl('fCompRelease', (f, el) => (num(el, 1, 2000) ?? false) !== false && void (f.compressor.releaseMs = num(el, 1, 2000)), 'change');
fxControl('fEq', (f, el) => void (f.eq.enabled = el.checked), 'change');
fxControl('fEqCut', (f, el) => void (f.eq.lowCutHz = Number(el.value)));
fxControl('fEqLow', (f, el) => void (f.eq.lowDb = Number(el.value)));
fxControl('fEqMid', (f, el) => void (f.eq.midDb = Number(el.value)));
fxControl('fEqHigh', (f, el) => void (f.eq.highDb = Number(el.value)));
for (const id of ['fEqLow', 'fEqMid', 'fEqHigh']) {
  $(id).addEventListener('dblclick', () => {
    $(id).value = '0';
    $(id).dispatchEvent(new Event('input'));
  });
}
fxControl('fDeess', (f, el) => void (f.deesser.enabled = el.checked), 'change');
fxControl('fDeessThr', (f, el) => void (f.deesser.thresholdDb = Number(el.value)));
fxControl('fDeessMax', (f, el) => void (f.deesser.maxReductionDb = Number(el.value)));
fxControl('fLimit', (f, el) => void (f.limiter.enabled = el.checked), 'change');
fxControl('fLimitCeil', (f, el) => void (f.limiter.ceilingDb = Number(el.value)));
for (const b of $('fPresets').querySelectorAll('[data-preset]')) {
  b.addEventListener('click', () => {
    const a = state.collection.audio.find((x) => x.id === state.fxId);
    if (!a) return;
    applyVoicePreset(a, b.dataset.preset);
    audioChanged({ render: false });
    renderFilters();
  });
}
/** Ducking controls (they live on the strip, not in its filters). */
function duckControl(id, apply, event = 'input') {
  $(id).addEventListener(event, () => {
    const a = state.collection.audio.find((x) => x.id === state.fxId);
    if (!a) return;
    apply(duckOf(a), $(id));
    audioChanged({ render: false });
    renderFilters();
  });
}
for (const id of ['fSync', 'fSyncNum']) {
  $(id).addEventListener(id === 'fSync' ? 'input' : 'change', () => {
    const a = state.collection.audio.find((x) => x.id === state.fxId);
    if (!a) return;
    a.syncOffsetMs = Math.round(clamp(Number($(id).value) || 0, 0, 2000));
    audioChanged({ render: false });
    renderFilters();
  });
}
duckControl('fDuck', (d, el) => void (d.enabled = el.checked), 'change');
duckControl('fDuckAmt', (d, el) => void (d.amountDb = Number(el.value)));
duckControl('fDuckThr', (d, el) => void (d.thresholdDb = Number(el.value)));
duckControl('fDuckRel', (d, el) => void (d.releaseMs = Number(el.value)));

$('fReset').addEventListener('click', () => {
  const a = state.collection.audio.find((x) => x.id === state.fxId);
  if (!a) return;
  a.filters = defaultFilters();
  audioChanged({ render: false });
  renderFilters();
});
$('fDone').addEventListener('click', closeFilters);
$('filtersModal').addEventListener('click', (e) => {
  if (e.target === $('filtersModal')) closeFilters();
});

async function refreshAudioDevices() {
  try {
    [state.audioDevices, state.audioApps] = await Promise.all([window.studio.listAudioDevices(), window.studio.listAudioApps()]);
  } catch {
    return;
  }
  // Rebuild the device lists without losing focus on an open dropdown.
  for (const a of state.collection.audio) {
    const m = meters.get(a.id);
    const sel = m?.strip.querySelector('select');
    if (!sel) continue;
    const current = sel.value;
    sel.innerHTML = '';
    for (const o of deviceOptions(a)) {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      sel.appendChild(opt);
    }
    sel.value = current;
  }
}

els.audioAdd = $('audioAdd');
els.audioMenu = $('audioMenu');
els.audioAdd.addEventListener('click', (e) => {
  e.stopPropagation();
  els.audioMenu.hidden = !els.audioMenu.hidden;
});
document.addEventListener('click', () => (els.audioMenu.hidden = true));
els.audioMenu.addEventListener('click', async (e) => {
  const kind = e.target.closest('[data-audio]')?.dataset.audio;
  if (!kind) return;
  els.audioMenu.hidden = true;
  await refreshAudioDevices();
  const count = state.collection.audio.filter((a) => a.kind === kind).length + 1;
  if (kind === 'soundboard') {
    ensureSoundboardStrip();
    audioChanged();
    document.querySelector('.mix-tab[data-mixtab="soundboard"]').click();
    return;
  }
  const name = kind === 'input' ? `Audio Input ${count}` : kind === 'app' ? `App Audio ${count}` : `Audio Output ${count}`;
  state.collection.audio.push({ id: uid(), name, kind, device: '', volumeDb: 0, muted: false, tracks: 1 });
  audioChanged();
});

// Meters: poll levels ~25x a second; smooth the fall and hold peaks for a second.
let levelsBusy = false;
async function pollLevels() {
  if (!state.ready || levelsBusy || document.hidden) return;
  levelsBusy = true;
  let levels = null;
  try {
    levels = await window.studio.audioLevels();
  } catch {
    // ignore
  }
  levelsBusy = false;
  if (!levels) return;
  const now = performance.now();
  const byId = new Map(levels.sources.map((src) => [src.id, src]));
  // Monitoring device trouble: say it once per new message.
  if ((levels.monitorError || null) !== (state.monitorError || null)) {
    state.monitorError = levels.monitorError || null;
    if (state.monitorError) showMessage(`Monitoring: ${state.monitorError}`, 'error');
    $('monitorDeviceBtn').classList.toggle('warn', Boolean(state.monitorError));
    $('monitorDeviceBtn').title = state.monitorError
      ? `Monitoring can't play: ${state.monitorError}`
      : 'Monitoring device: where strips set to Monitor are heard';
  }
  renderLoudness(levels.loudness);
  if (state.fxMeter) {
    const src = byId.get(state.fxId);
    for (let ch = 0; ch < 2; ch++) {
      const target = meterPos(src?.peak[ch] || 0);
      const m = state.fxMeter;
      m.level[ch] = target > m.level[ch] ? target : Math.max(target, m.level[ch] - 0.035);
      m.fills[ch].style.transform = `scaleX(${m.level[ch]})`;
    }
  }
  for (const [id, m] of meters) {
    // A media file that isn't on screen isn't in the mix: let its meter fall to silence.
    const src = byId.get(id) || { peak: [0, 0], error: '' };
    for (let ch = 0; ch < 2; ch++) {
      const target = meterPos(src.peak[ch] || 0);
      m.level[ch] = target > m.level[ch] ? target : Math.max(target, m.level[ch] - 0.035);
      if (target >= m.hold[ch] || now - m.holdAt[ch] > 1000) {
        m.hold[ch] = target;
        m.holdAt[ch] = now;
      }
      m.fills[ch].style.transform = `scaleY(${m.level[ch]})`;
      m.holds[ch].style.bottom = `calc(${m.hold[ch] * 100}% - 1px)`;
      m.holds[ch].style.opacity = m.hold[ch] > 0.01 ? '0.85' : '0';
    }
    // Ducking: show how far it's turned down right now.
    const duck = src.duckDb || 0;
    const ducking = duck > 0.5;
    m.strip.classList.toggle('ducking', ducking);
    if (m.duckEl) {
      m.duckEl.hidden = !ducking;
      if (ducking) m.duckEl.textContent = `−${duck.toFixed(0)}`;
    }
    const err = src.error || '';
    m.strip.classList.toggle('has-error', Boolean(err));
    m.errorEl.hidden = !err;
    if (m.errorEl.textContent !== err) {
      m.errorEl.textContent = err;
      m.errorEl.title = err;
    }
  }
}
// Meters only need updating while you can see them.
setInterval(() => document.hidden || pollLevels(), 40);

/** The stream's loudness, from the track that goes to the stream. */
const LUFS_MIN = -40;
const LUFS_MAX = -6;
const lufsPos = (v) => clamp((v - LUFS_MIN) / (LUFS_MAX - LUFS_MIN), 0, 1);
let lufsShown = -70;
function renderLoudness(loudness) {
  if (!Array.isArray(loudness)) return;
  const t = clamp(Number(state.settings?.streamTrack) || 0, 0, 5);
  const [momentary, short] = loudness[t] || [-70, -70];
  lufsShown = momentary > lufsShown ? momentary : Math.max(momentary, lufsShown - 0.6);
  $('lufsFill').style.transform = `scaleY(${lufsPos(lufsShown)})`;
  $('lufsMark').style.bottom = `${lufsPos(short) * 100}%`;
  $('lufsMark').style.opacity = short > LUFS_MIN ? '1' : '0';
  $('lufsValue').textContent = short > -69 ? short.toFixed(1) : '–';
  const st = short <= -60 ? ['silent', 'quiet'] : short < -18 ? ['too quiet', 'low'] : short > -10 ? ['too loud', 'hot'] : ['good', 'good'];
  $('lufsState').textContent = st[0];
  $('lufsPanel').dataset.state = st[1];
}

// Mixer / Soundboard tabs.
for (const tab of document.querySelectorAll('.mix-tab')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll('.mix-tab')) t.classList.toggle('active', t === tab);
    const board = tab.dataset.mixtab === 'soundboard';
    $('soundboard').hidden = !board;
    $('strips').hidden = board;
    $('lufsPanel').hidden = board;
    if (board) renderSoundboard();
  });
}

// Size the meter gradient to the meter's height so colours line up with dB positions.
new ResizeObserver((entries) => {
  for (const e of entries) e.target.style.setProperty('--meter-h', `${e.contentRect.height}px`);
}).observe($('strips'));

// ---------------------------------------------------------------------------
// Recording, screenshots
// ---------------------------------------------------------------------------

function renderControls() {
  els.recordBtn.disabled = !state.ready || state.busy;
  els.recordBtn.textContent = state.recording ? 'Stop Recording' : 'Start Recording';
  els.recordBtn.classList.toggle('active', state.recording);
  els.streamBtn.disabled = !state.ready || state.streamBusy;
  els.streamBtn.textContent = state.streaming ? 'End Stream' : 'Go Live';
  els.streamBtn.classList.toggle('active', state.streaming);
  els.bitrateRow.hidden = !state.streaming;
  els.shotBtn.disabled = !state.ready;
  els.settingsBtn.disabled = state.recording || state.streaming;
  els.settingsBtn.title = els.settingsBtn.disabled ? 'Stop recording and streaming to change settings' : '';
  els.recPill.hidden = !state.recording;
  els.livePill.hidden = !state.streaming;
  sendRemoteState();
  els.stage.classList.toggle('recording', (state.recording || state.streaming) && !studioOn());
  els.programStage.classList.toggle('recording', state.recording || state.streaming);
  if (state.lastFile) {
    els.lastFile.hidden = false;
    els.lastFileLabel.textContent = state.lastFile.endsWith('.png') ? 'Last screenshot' : 'Last recording';
    els.lastFileLink.textContent = baseName(state.lastFile);
    els.lastFileLink.title = state.lastFile;
  }
}

els.recordBtn.addEventListener('click', () => toggleRecording());
async function toggleRecording() {
  if (state.busy) return;
  state.busy = true;
  renderControls();
  try {
    if (state.recording) {
      showMessage('Finishing recording…');
      showMessage(state.editableRec ? 'Finishing the recording and its editing files…' : 'Finishing recording…');
      const r = await window.studio.stopRecording();
      state.recording = false;
      state.editableRec = false;
      const file = typeof r === 'string' ? r : r?.file;
      if (file) {
        state.lastFile = file;
        showMessage(r?.folder ? `Saved ${baseName(file)} with its editing files (sources, timeline) in “${baseName(r.folder)}”` : `Saved ${baseName(file)}`, 'ok');
      }
    } else {
      const r = await window.studio.startRecording();
      const file = typeof r === 'string' ? r : r.file;
      state.recording = true;
      state.editableRec = Boolean(r?.editable);
      if (r?.editable) {
        const e = r.editable;
        const parts = [`${e.stems} audio ${e.stems === 1 ? 'strip' : 'strips'} on ${e.stems === 1 ? 'its own track' : 'their own tracks'}`];
        if (e.sources.length) parts.push(`${e.sources.join(', ')} on ${e.sources.length === 1 ? 'its' : 'their'} own`);
        showMessage(`Editable recording: ${parts.join(', ')}${e.skipped.length ? `. Not recorded on its own: ${e.skipped.join('; ')}` : ''}`, e.skipped.length ? 'error' : '');
      } else {
        showMessage(`Recording to ${baseName(file)}`);
      }
      for (const n of r?.notices || []) showMessage(n, 'error');
      const heavy = encoderOverload(r);
      if (heavy) showMessage(heavy, 'error');
    }
  } catch (err) {
    showMessage(cleanError(err), 'error');
    throw err;
  } finally {
    state.busy = false;
    renderControls();
    sendRemoteState();
  }
}

els.streamBtn.addEventListener('click', () => toggleStream().catch(() => {}));
/** `ask`: confirm before ending (not asked for a Stream Deck press, which is deliberate). */
async function toggleStream({ ask = true } = {}) {
  if (state.streamBusy) return;
  // SRT and WHIP addresses can carry everything themselves; a key is optional there (0.24).
  const keyless = state.settings.stream.service === 'custom' && /^(srt|https?):\/\//i.test(String(state.settings.stream.server || '').trim());
  if (!state.streaming && !state.settings.stream.hasKey && !keyless) {
    if (!ask) throw new Error('Add your stream key in Metrr’s Settings first.');
    openSettings('stream');
    $('sNote').textContent = 'Add your stream key to go live.';
    return;
  }
  if (ask && state.streaming && !confirm('End the stream?')) return;
  state.streamBusy = true;
  renderControls();
  try {
    if (state.streaming) {
      await window.studio.stopStream();
      state.streaming = false;
      showMessage('Stream ended', 'ok');
    } else {
      els.brInput.value = String(state.settings.streamBitrateKbps);
      const started = await window.studio.startStream();
      state.streaming = true;
      els.livePill.classList.add('connecting');
      els.liveLabel.textContent = 'CONNECTING';
      const eb = started?.enhanced;
      showMessage(eb ? `Enhanced Broadcasting: ${eb.tracks.length} tracks${eb.dual ? ' (Dual Format)' : ''} · ${eb.tracks.join(' · ')}` : 'Connecting to the server…');
      if (eb?.warning) showMessage(`Twitch: ${eb.warning}`);
      if (started?.problems?.length) showMessage(`Live, but: ${started.problems.join(' · ')}`, 'error');
    }
  } catch (err) {
    showMessage(cleanError(err), 'error');
    throw err;
  } finally {
    state.streamBusy = false;
    renderControls();
    sendRemoteState();
  }
}

// Live bitrate: applied to the running stream without reconnecting.
let bitrateTimer = null;
function setBitrate(kbps) {
  const v = clamp(Math.round(kbps / 50) * 50, 500, 50000);
  els.brInput.value = String(v);
  clearTimeout(bitrateTimer);
  bitrateTimer = setTimeout(async () => {
    state.settings.streamBitrateKbps = await window.studio.setStreamBitrate(v);
    showMessage(`Stream bitrate set to ${v.toLocaleString()} kbps`, 'ok');
  }, 350);
}
$('brDown').addEventListener('click', () => setBitrate(Number(els.brInput.value) - 500));
$('brUp').addEventListener('click', () => setBitrate(Number(els.brInput.value) + 500));
els.brInput.addEventListener('change', () => setBitrate(Number(els.brInput.value)));

els.shotBtn.addEventListener('click', () => takeScreenshot().catch(() => {}));
async function takeScreenshot() {
  try {
    const file = await window.studio.saveScreenshot();
    state.lastFile = file;
    showMessage(`Saved ${baseName(file)}`, 'ok');
    renderControls();
    return file;
  } catch (err) {
    showMessage(cleanError(err), 'error');
    throw err;
  }
}

els.lastFileLink.addEventListener('click', () => window.studio.revealFile(state.lastFile));

// ---------------------------------------------------------------------------
// Settings dialog
// ---------------------------------------------------------------------------

const SERVICE_HINTS = {
  twitch: 'Find your key at dashboard.twitch.tv → Settings → Stream.',
  youtube: 'Find your key in YouTube Studio → Go live → Stream settings.',
  kick: 'On kick.com → Dashboard → Settings → Stream URL & Key, copy both the Stream URL (rtmps://…) and the key.',
  custom: 'Paste the server address and stream key from your platform. RTMP / RTMPS: rtmp://…, plus the key. SRT: srt://host:port (the key goes in as the stream ID). WHIP: the https:// address, with its bearer token as the key (if it has one).',
};

function selectTab(name) {
  for (const b of $('settingsTabs').querySelectorAll('button')) b.classList.toggle('active', b.dataset.tab === name);
  for (const p of els.settingsModal.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
  if (name === 'about') renderAbout();
  if (name === 'backups') renderBackups();
  if (name === 'alerts' && window.renderAlertsPanel) window.renderAlertsPanel();
}
$('settingsTabs').addEventListener('click', (e) => {
  const tab = e.target.closest('[data-tab]')?.dataset.tab;
  if (tab) selectTab(tab);
});

function renderServiceFields() {
  const service = $('sService').value;
  const fixed = state.settings.serviceServers?.[service];
  $('sServerField').hidden = Boolean(fixed);
  $('sServerLabel').textContent = service === 'kick' ? 'Stream URL (from Kick)' : 'Server';
  $('sServer').placeholder = service === 'custom' ? 'rtmps://…, srt://… or https://… (WHIP)' : 'rtmps://…';
  $('sKeyHint').textContent = SERVICE_HINTS[service] || '';
}
$('sService').addEventListener('change', renderServiceFields);
$('sKeyShow').addEventListener('click', () => {
  const k = $('sKey');
  k.type = k.type === 'password' ? 'text' : 'password';
  $('sKeyShow').textContent = k.type === 'password' ? 'Show' : 'Hide';
});

function fillTrackChecks(el, selected) {
  el.innerHTML = '';
  for (let t = 0; t < 6; t++) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `track-toggle${selected.includes(t) ? ' on' : ''}`;
    b.textContent = String(t + 1);
    b.title = `Track ${t + 1}`;
    b.addEventListener('click', () => b.classList.toggle('on'));
    el.appendChild(b);
  }
}

// --- Import from OBS ------------------------------------------------------------

const obsUi = { file: null, folder: null, result: null };

async function openObsImport() {
  obsUi.file = null;
  obsUi.folder = null;
  obsUi.result = null;
  $('obsPick').hidden = false;
  $('obsReport').hidden = true;
  $('obsGo').textContent = 'Import';
  $('obsCancel').hidden = false;
  $('obsFolder').textContent = 'The pack’s own folder';
  $('obsModal').hidden = false;
  const list = $('obsList');
  list.innerHTML = '<li class="empty">Looking for OBS and Streamlabs scene collections…</li>';
  const found = await window.studio.obsCollections();
  list.innerHTML = '';
  if (!found.length) list.innerHTML = '<li class="empty">No OBS or Streamlabs scene collections found on this PC. Choose a .json file instead.</li>';
  for (const c of found) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="n"></span><span class="m"></span>';
    li.querySelector('.n').textContent = c.name;
    li.querySelector('.m').textContent = `${c.app === 'streamlabs' ? 'Streamlabs · ' : 'OBS · '}${c.scenes} scene${c.scenes === 1 ? '' : 's'} · ${new Date(c.modified).toLocaleDateString()}`;
    li.addEventListener('click', () => selectObsFile(c.path, li));
    list.appendChild(li);
  }
  if (found[0]) selectObsFile(found[0].path, list.firstChild);
  else $('obsGo').disabled = true;
}

function selectObsFile(file, li) {
  obsUi.file = file;
  for (const x of $('obsList').children) x.classList.toggle('on', x === li);
  $('obsGo').disabled = !file;
}

$('obsImportBtn').addEventListener('click', openObsImport);
$('bObs').addEventListener('click', () => {
  els.settingsModal.hidden = true;
  openObsImport();
});
$('obsBrowse').addEventListener('click', async () => {
  const file = await window.studio.obsBrowse();
  if (!file) return;
  const list = $('obsList');
  const li = document.createElement('li');
  li.innerHTML = '<span class="n"></span><span class="m">chosen file</span>';
  li.querySelector('.n').textContent = baseName(file);
  li.title = file;
  li.addEventListener('click', () => selectObsFile(file, li));
  list.querySelector('.empty')?.remove();
  list.prepend(li);
  selectObsFile(file, li);
});
$('obsFolderPick').addEventListener('click', async () => {
  const folder = await window.studio.pickFolder();
  if (!folder) return;
  obsUi.folder = folder;
  $('obsFolder').textContent = ltr(folder);
});
$('obsCancel').addEventListener('click', () => ($('obsModal').hidden = true));
$('obsGo').addEventListener('click', async () => {
  if (obsUi.result) {
    $('obsModal').hidden = true;
    return;
  }
  if (!obsUi.file) return;
  const replace = document.querySelector('input[name="obsMode"]:checked').value === 'replace';
  $('obsGo').disabled = true;
  $('obsGo').textContent = 'Importing…';
  let result;
  try {
    result = await window.studio.obsImport(obsUi.file, { searchDir: obsUi.folder, bundles: $('obsBundles').checked });
  } catch (err) {
    showMessage(`Couldn’t read that file: ${err.message}`, 'error');
    $('obsGo').disabled = false;
    $('obsGo').textContent = 'Import';
    return;
  }
  await window.studio.saveCollection(state.collection);
  await window.studio.vaultSnapshotNow('before obs import');
  applyObsImport(result.collection, { replace, audio: $('obsAudio').checked, transition: $('obsTransition').checked });
  obsUi.result = result;
  showObsReport(result.report, replace);
  $('obsGo').disabled = false;
});

function applyObsImport(imported, { replace, audio, transition: useTransition }) {
  const c = state.collection;
  if (replace) {
    c.scenes = imported.scenes;
    c.bundles = imported.bundles;
  } else {
    const names = new Set(c.scenes.map((sc) => sc.name));
    for (const sc of imported.scenes) {
      while (names.has(sc.name)) sc.name = `${sc.name} (OBS)`;
      names.add(sc.name);
      c.scenes.push(sc);
    }
    bundles().push(...imported.bundles);
  }
  if (audio) {
    if (replace) c.audio = imported.audio.length ? imported.audio : c.audio;
    else {
      const have = new Set(c.audio.map((a) => `${a.kind}|${a.device}`));
      for (const a of imported.audio) {
        const key = `${a.kind}|${a.device}`;
        // A default device already in the mixer (Desktop Audio, Mic) isn't added twice.
        if (have.has(key)) continue;
        have.add(key);
        c.audio.push(a);
      }
    }
  }
  if (useTransition && imported.transition) c.transition = { ...defaultTransition(), ...imported.transition };
  if (imported.scenes.length) {
    c.currentSceneId = imported.currentSceneId || imported.scenes[0].id;
    if (studioOn()) c.programSceneId = replace ? c.currentSceneId : c.programSceneId;
  }
  state.selectedId = null;
  pushAudio();
  changed();
  renderMixer();
}

function showObsReport(r, replace) {
  const box = $('obsReport');
  const list = (title, items, fmt) =>
    items.length ? `<h4>${title}</h4><ul>${items.map((x) => `<li>${escapeHtml(fmt(x))}</li>`).join('')}</ul>` : '';
  box.innerHTML =
    `<div class="ok">Imported ${r.scenes} scene${r.scenes === 1 ? '' : 's'}, ${r.bundles} bundle${r.bundles === 1 ? '' : 's'}, ${r.sources} source${r.sources === 1 ? '' : 's'} and ${r.audio} audio source${r.audio === 1 ? '' : 's'}${replace ? ' (your old scenes are saved as a snapshot under Backups)' : ''}.</div>` +
    list(`Found in the pack’s folder (${r.relinked.length})`, r.relinked, (x) => `${x.name} (for ${x.owner})`) +
    list(`Missing files (${r.missing.length})`, r.missing, (x) => `${baseName(x.path)} (for ${x.owner}): choose its folder with “Also look in” and import again, or re-pick it in the source’s properties`) +
    list(`Not brought over (${r.unsupported.length})`, r.unsupported, (x) => `${x.what} on ${x.on}: ${x.why}`) +
    list('Worth checking', r.notes, (x) => x) +
    '<div class="muted">Imported files are backed up to the vault automatically.</div>';
  $('obsPick').hidden = true;
  box.hidden = false;
  $('obsCancel').hidden = true;
  $('obsGo').textContent = 'Done';
}

// --- Backups (asset vault) ----------------------------------------------------

async function renderBackups() {
  const list = $('bSnaps');
  const snaps = await window.studio.vaultSnapshots();
  list.innerHTML = '';
  if (!snaps.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No snapshots yet: one is saved every 10 minutes while you edit.';
    list.appendChild(li);
  }
  for (const snap of snaps) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="when"></span><span class="meta"></span><button class="btn small">Restore</button>';
    li.querySelector('.when').textContent = new Date(snap.time).toLocaleString();
    li.querySelector('.meta').textContent = `${snap.scenes} scene${snap.scenes === 1 ? '' : 's'}${snap.label ? ` · ${snap.label}` : ''}`;
    li.querySelector('button').addEventListener('click', async () => {
      if (state.recording || state.streaming) {
        showMessage('Stop streaming and recording before restoring a snapshot.', 'error');
        return;
      }
      await window.studio.vaultRestoreSnapshot(snap.name);
      location.reload();
    });
    list.appendChild(li);
  }
}

$('bSnapNow').addEventListener('click', async () => {
  await window.studio.saveCollection(state.collection);
  await window.studio.vaultSnapshotNow();
  renderBackups();
});
$('bOpen').addEventListener('click', () => window.studio.vaultOpen());
$('bExport').addEventListener('click', async () => {
  await window.studio.saveCollection(state.collection);
  try {
    const out = await window.studio.vaultExport(null);
    if (out) showMessage(`Exported ${state.collection.scenes.length} scenes and ${out.files} files${out.skipped.length ? ` (${out.skipped.length} missing files left out)` : ''}.`);
  } catch (err) {
    showMessage(`Couldn't export: ${err.message}`, 'error');
  }
});
$('bImport').addEventListener('click', async () => {
  try {
    const pack = await window.studio.vaultImport();
    if (!pack) return;
    mergePack(pack);
    showMessage(`Imported ${pack.scenes.length} scene${pack.scenes.length === 1 ? '' : 's'}. A snapshot from before the import is under Backups.`);
  } catch (err) {
    showMessage(`Couldn't import: ${err.message}`, 'error');
  }
});

/** Add a pack's scenes and bundles, with fresh ids so nothing clashes with what's already here. */
function mergePack(pack) {
  const bundleIds = new Map();
  for (const b of pack.bundles || []) {
    const id = `bundle-${uid()}`;
    bundleIds.set(b.id, id);
    bundles().push({ ...b, id, items: b.items.map((i) => ({ ...i, id: uid() })) });
  }
  const names = new Set(state.collection.scenes.map((sc) => sc.name));
  const sceneIds = new Map(pack.scenes.map((sc) => [sc.id, uid()]));
  for (const sc of pack.scenes) {
    let name = sc.name;
    while (names.has(name)) name = `${name} (imported)`;
    names.add(name);
    state.collection.scenes.push({
      ...sc,
      id: sceneIds.get(sc.id),
      name,
      items: sc.items.map((i) => {
        const item = { ...i, id: uid() };
        if (i.source.type === 'bundle') item.source = { ...i.source, bundleId: bundleIds.get(i.source.bundleId) || i.source.bundleId };
        if (i.source.type === 'scene') item.source = { ...i.source, sceneId: sceneIds.get(i.source.sceneId) || i.source.sceneId };
        return item;
      }),
    });
  }
  const t = transition();
  if (pack.transition?.stingerPath && !t.stingerPath) t.stingerPath = pack.transition.stingerPath;
  changed();
}

/** Files put back by the vault: reload the sources that use them. */
function reloadSourcesFor(paths) {
  if (!paths.length) return;
  state.reloadPaths = new Set(paths);
  pushScene();
  setTimeout(() => {
    state.reloadPaths = null;
    pushScene();
  }, 300);
}

window.studio.onVaultRestored((report) => {
  if (report.collection) {
    // Some files were pointed at the vault copy: take the updated paths.
    const fresh = report.collection;
    state.collection.scenes = fresh.scenes;
    state.collection.bundles = fresh.bundles || [];
    if (fresh.transition) state.collection.transition = fresh.transition;
  }
  const names = [...report.restored, ...report.relinked].map(baseName);
  showMessage(`Restored ${names.length} missing file${names.length === 1 ? '' : 's'} from the vault: ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}`);
  reloadSourcesFor(report.restored);
  changed();
});

// --- About + updates ---------------------------------------------------------

async function renderAbout() {
  const about = await window.studio.about();
  $('aVersion').textContent = `Version ${about.version}${about.build ? ` · build ${about.build}` : ''}`;
  $('aDetails').textContent = `Engine v${about.engine || '—'} · Electron ${about.electron}${about.packaged ? '' : ' · development build (no update checks)'}`;
  renderUpdate(await window.studio.updateState());
}

function renderUpdate(st) {
  state.update = st || { status: 'idle' };
  const { status, update, error, progress } = state.update;
  const statusEl = $('uStatus');
  const action = $('uAction');
  statusEl.classList.remove('bad');
  statusEl.title = '';
  $('uBar').hidden = status !== 'downloading';
  action.disabled = status === 'checking' || status === 'downloading';
  action.textContent = 'Check for updates';
  $('updatePill').hidden = status !== 'ready';
  switch (status) {
    case 'checking':
      statusEl.textContent = 'Checking for updates…';
      break;
    case 'none':
      statusEl.textContent = 'You’re on the latest version.';
      break;
    case 'available':
      statusEl.textContent = `Version ${update.version} is available.`;
      break;
    case 'downloading':
      statusEl.textContent = `Downloading ${update.version}… ${Math.round((progress || 0) * 100)}%`;
      $('uFill').style.width = `${Math.round((progress || 0) * 100)}%`;
      break;
    case 'ready':
      statusEl.textContent = `Version ${update.version}${update.build ? ` build ${update.build}` : ''} is ready to install.`;
      action.textContent = 'Restart to update';
      $('updatePillText').textContent = `Restart to update to ${update.version}`;
      break;
    case 'error':
      statusEl.textContent = state.update.reason === 'missing'
        ? `No update info found yet (${error || 'nothing published'}). Try again later.`
        : 'Couldn’t check for updates. Check your internet connection and try again.';
      statusEl.title = error || '';
      statusEl.classList.add('bad');
      break;
    default:
      statusEl.textContent = 'Updates are checked automatically.';
  }
}

async function installUpdate() {
  const result = await window.studio.installUpdate();
  if (result?.ok) showMessage('Installing the update. Metrr Studio will reopen when it’s done.');
  else showMessage(result?.reason || 'The update isn’t ready yet.', 'error');
}

$('uAction').addEventListener('click', () => {
  if (state.update?.status === 'ready') installUpdate();
  else window.studio.checkForUpdates().then(renderUpdate);
});
$('updatePill').addEventListener('click', installUpdate);
$('aLogs').addEventListener('click', () => window.studio.openLogs());
async function openBugReport() {
  $('reportText').value = 'Collecting…';
  $('reportModal').hidden = false;
  $('reportText').value = await window.studio.bugReport().catch((e) => `Couldn't make the report: ${cleanError(e)}`);
}
$('aReport').addEventListener('click', openBugReport);
$('reportClose').addEventListener('click', () => ($('reportModal').hidden = true));
$('reportCopy').addEventListener('click', () => navigator.clipboard.writeText($('reportText').value).then(() => showMessage('Bug report copied', 'ok')));
$('reportSave').addEventListener('click', async () => {
  const file = await window.studio.saveReport($('reportText').value);
  if (file) {
    $('reportModal').hidden = true;
    showMessage(`Saved ${baseName(file)}`, 'ok');
  }
});
$('aSite').addEventListener('click', (e) => {
  e.preventDefault();
  window.studio.openSite();
});
window.studio.onUpdateState(renderUpdate);

function renderVodHint() {
  const twitch = $('sService').value === 'twitch';
  const vod = Number($('sVodTrack').value);
  const live = Number($('sStreamTrack').value) || 0;
  $('sVodField').hidden = !twitch;
  const note = $('sVodNote');
  note.hidden = !twitch;
  if (!twitch) return;
  if (vod < 0) note.textContent = 'Your VOD and clips use the same audio as the live stream.';
  else if (vod === live) note.textContent = 'The VOD track is the same as the live track, so it has no effect. Pick another track.';
  else {
    const strips = (state.collection?.audio || []).filter((a) => !((a.tracks ?? 1) & (1 << vod))).map((a) => a.name);
    note.textContent = strips.length
      ? `Viewers hear Track ${live + 1} live; the VOD and clips get Track ${vod + 1}, which leaves out: ${strips.join(', ')}.`
      : `Every mixer strip is on Track ${vod + 1}, so the VOD will sound the same as live. Turn Track ${vod + 1} off on your music strip.`;
  }
}
/** Settings → Stream: Enhanced Broadcasting is a Twitch thing; Dual Format needs it. */
function renderEnhanced() {
  const twitch = $('sService').value === 'twitch';
  $('sEnhancedBox').hidden = !twitch;
  const on = $('sEnhanced').checked;
  $('sDualFormat').disabled = !on;
  $('sMaxTracks').disabled = !on;
  $('sMaxKbps').disabled = !on;
  const note = $('sEnhancedNote');
  const enc = $('sEncoder')?.value;
  const parts = [];
  if (on && enc?.startsWith('x264')) parts.push('Twitch wants a GPU encoder (NVIDIA, AMD or Intel) for Enhanced Broadcasting; set Video encoder to Auto or your GPU under Output.');
  if (on && $('sDualFormat').checked) parts.push(`The vertical canvas (${state.collection?.vertical?.width || 1080}×${state.collection?.vertical?.height || 1920}) goes out with your stream even when its pane is hidden. Lay it out with the Vertical button.`);
  if (on) parts.push('If Twitch can’t set it up when you go live, Metrr streams the usual way and tells you why.');
  note.textContent = parts.join(' ');
  note.hidden = !parts.length;
}
['sEnhanced', 'sDualFormat', 'sService'].forEach((id) => $(id).addEventListener('change', renderEnhanced));
$('sVodTrack').addEventListener('change', renderVodHint);
$('sStreamTrack').addEventListener('change', renderVodHint);
$('sService').addEventListener('change', renderVodHint);

async function openSettings(tab = 'stream') {
  const s = state.settings;
  renderRemoteSettings();
  $('sNote').textContent = '';
  $('sService').value = s.stream.service;
  $('sServer').value = s.stream.server || '';
  $('sEnhanced').checked = Boolean(s.stream.enhanced);
  $('sDualFormat').checked = Boolean(s.stream.dualFormat);
  $('sMaxTracks').value = String(s.stream.maxTracks || 0);
  $('sMaxKbps').value = String(s.stream.maxKbps || 0);
  renderEnhanced();
  $('sKey').value = '';
  $('sKey').type = 'password';
  $('sKeyShow').textContent = 'Show';
  $('sKey').placeholder = s.stream.hasKey ? 'Saved (encrypted). Type to replace.' : 'Paste your stream key';
  renderServiceFields();

  $('sStreamBitrate').value = String(s.streamBitrateKbps);
  $('sStreamRes').value = s.streamResolution || 'auto';
  $('sStreamTrack').innerHTML = [0, 1, 2, 3, 4, 5].map((t) => `<option value="${t}">Track ${t + 1}</option>`).join('');
  $('sStreamTrack').value = String(s.streamTrack || 0);
  $('sVodTrack').innerHTML =
    '<option value="-1">Off (VOD uses the live audio)</option>' +
    [0, 1, 2, 3, 4, 5].map((t) => `<option value="${t}">Track ${t + 1}</option>`).join('');
  $('sVodTrack').value = String(Number.isInteger(s.vodTrack) ? s.vodTrack : -1);
  renderVodHint();
  $('sQuality').value = String(s.bitrateKbps);
  $('sFormat').value = s.recordFormat || 'mp4';
  $('sCodec').value = s.recordCodec || 'h264';
  $('sSegments').value = String(s.segmentMinutes || 0);
  if (typeof fillReplaySettings === 'function') fillReplaySettings(s);
  $('sEditable').checked = Boolean(s.editableRecording);
  $('sEditableLive').checked = s.editableOnlyLive !== false;
  fillTrackChecks($('sRecordTracks'), s.recordTracks || [0]);
  $('sOutput').textContent = ltr(s.outputDir);
  $('sOutput').title = s.outputDir;

  $('sCanvas').value = `${s.canvasWidth}x${s.canvasHeight}`;
  $('sFps').value = String(s.fps);
  renderFeatures();
  renderVerticalSettings();
  infoRefreshStatus();

  selectTab(tab);
  els.settingsModal.hidden = false;

  // Probing encoders starts each one briefly, so it's done once, when Settings first opens.
  const enc = $('sEncoder');
  if (!state.encoders.length) {
    enc.innerHTML = '<option value="auto">Auto (checking your GPU…)</option>';
    state.encoders = await window.studio.listEncoders();
  }
  enc.innerHTML = '<option value="auto">Auto (best available)</option>';
  // One entry per GPU, by its name (0.24): "nvenc" is the first NVIDIA GPU, "nvenc:1" the second.
  // Without the GPU list (a Mac, an older engine) it's one entry per brand, as before.
  if (!state.encoderDevices) state.encoderDevices = await window.studio.listEncoderDevices().catch(() => []);
  const SHORT = { nvenc: 'NVENC', amf: 'AMF', qsv: 'QuickSync' };
  for (const e of state.encoders.filter((x) => !x.codec || x.codec === 'h264')) {
    const gpus = (state.encoderDevices || []).filter((d) => d.kind === e.id);
    if (gpus.length) {
      for (const d of gpus) {
        const opt = document.createElement('option');
        opt.value = d.id.endsWith(':0') ? e.id : d.id;
        const ok = d.codecs.includes('h264') || (d.id.endsWith(':0') && e.available);
        opt.textContent = `${d.name} (${SHORT[d.kind] || e.name})${ok ? '' : ' (can’t encode)'}`;
        opt.disabled = !ok;
        enc.appendChild(opt);
      }
      continue;
    }
    const opt = document.createElement('option');
    opt.value = e.id;
    opt.textContent = e.available ? e.name : `${e.name} (not available on this PC)`;
    opt.disabled = !e.available;
    enc.appendChild(opt);
  }
  enc.value = s.encoder || 'auto';
  // Recording and per-source encoders: the same list, with "same as" first.
  for (const [id, same, val] of [['sRecordEncoder', 'Same as the stream', s.recordEncoder], ['sIsoEncoder', 'Same as the recording', s.isoEncoder]]) {
    const sel = $(id);
    sel.innerHTML = `<option value="">${same}</option>`;
    for (const o of [...enc.options].slice(1)) sel.appendChild(o.cloneNode(true));
    sel.value = val || '';
    if (sel.selectedOptions[0]?.disabled || sel.value !== (val || '')) sel.value = '';
  }
  // Which codecs this PC can record (any encoder for it works).
  for (const opt of $('sCodec').options) {
    const ok = opt.value === 'h264' || state.encoders.some((e) => e.codec === opt.value && e.available);
    opt.disabled = !ok;
    opt.textContent = opt.textContent.replace(/ \(not on this PC\)$/, '') + (ok ? '' : ' (not on this PC)');
  }
  if ($('sCodec').selectedOptions[0]?.disabled) $('sCodec').value = 'h264';
}

els.settingsBtn.addEventListener('click', () => openSettings('stream'));
$('sCancel').addEventListener('click', () => (els.settingsModal.hidden = true));
$('sOutput').addEventListener('click', () => window.studio.openOutputDir());
$('sOutputChange').addEventListener('click', async () => {
  const dir = await window.studio.chooseOutputDir();
  state.settings.outputDir = dir;
  $('sOutput').textContent = ltr(dir);
  $('sOutput').title = dir;
});

$('sApply').addEventListener('click', async () => {
  const [w, h] = $('sCanvas').value.split('x').map(Number);
  const recordTracks = [...$('sRecordTracks').children].map((b, i) => (b.classList.contains('on') ? i : -1)).filter((i) => i >= 0);
  const patch = {
    canvasWidth: w,
    canvasHeight: h,
    fps: Number($('sFps').value),
    bitrateKbps: Number($('sQuality').value),
    recordFormat: $('sFormat').value,
    recordCodec: $('sCodec').value,
    segmentMinutes: Number($('sSegments').value) || 0,
    ...(typeof replaySettingsPatch === 'function' ? replaySettingsPatch() : {}),
    editableRecording: $('sEditable').checked,
    editableOnlyLive: $('sEditableLive').checked,
    recordTracks: recordTracks.length ? recordTracks : [0],
    encoder: $('sEncoder').value || 'auto',
    recordEncoder: $('sRecordEncoder').value,
    isoEncoder: $('sIsoEncoder').value,
    streamBitrateKbps: clamp(Number($('sStreamBitrate').value) || 6000, 500, 50000),
    streamResolution: $('sStreamRes').value,
    streamTrack: Number($('sStreamTrack').value) || 0,
    vodTrack: Number($('sVodTrack').value),
    stream: {
      service: $('sService').value,
      server: $('sServer').value.trim(),
      key: $('sKey').value,
      enhanced: $('sEnhanced').checked,
      dualFormat: $('sDualFormat').checked,
      maxTracks: Number($('sMaxTracks').value) || 0,
      maxKbps: Number($('sMaxKbps').value) || 0,
    },
  };
  const oldW = state.settings.canvasWidth;
  const oldH = state.settings.canvasHeight;
  $('sApply').disabled = true;
  try {
    const res = await window.studio.updateSettings(patch);
    adoptSettings(res, oldW, oldH);
    els.settingsModal.hidden = true;
  } catch (err) {
    showMessage(cleanError(err), 'error');
  } finally {
    $('sApply').disabled = false;
  }
});

/** New settings from main (Apply, a profile switch, the setup wizard): keep the layout looking
 *  the same on a new canvas size, and refresh what depends on them. */
function adoptSettings(res, oldW, oldH) {
    // Keep the layout looking the same on a new canvas size.
  if (res.settings.canvasWidth !== oldW || res.settings.canvasHeight !== oldH) {
    const kx = res.settings.canvasWidth / oldW;
    const ky = res.settings.canvasHeight / oldH;
    for (const scene of state.collection.scenes) {
      for (const item of scene.items) {
        const t = item.transform;
        t.x *= kx;
        t.y *= ky;
        t.scaleX *= kx;
        t.scaleY *= ky;
        if (item.source.type === 'color' && item.source.width === oldW && item.source.height === oldH) {
          item.source = { ...item.source, width: res.settings.canvasWidth, height: res.settings.canvasHeight };
          t.scaleX /= kx;
          t.scaleY /= ky;
        }
      }
    }
  }
  state.settings = res.settings;
  applyEngineInfo(res.gpu, res.startError);
  els.stage.style.aspectRatio = `${canvasW()} / ${canvasH()}`;
  els.stage.style.setProperty('--ar', String(canvasW() / canvasH()));
  changed();
  pushAudio();
}

// ---------------------------------------------------------------------------
// Status polling
// ---------------------------------------------------------------------------

async function pollStatus() {
  if (!state.ready) return;
  let s;
  try {
    s = await window.studio.status();
  } catch {
    return;
  }
  if (!s) return;

  els.statCanvas.textContent = `Canvas ${s.canvasWidth}×${s.canvasHeight} @ ${s.fps}`;
  els.statRender.textContent = `Render ${s.renderFps.toFixed(1)} fps · ${s.frameMs.toFixed(1)} ms${s.laggedFrames ? ` · ${s.laggedFrames} lagged` : ''}`;
  if (typeof renderStats === 'function') renderStats(s);
  if (typeof window.onOutputsStatus === 'function') window.onOutputsStatus(s);
  const rec = s.outputs.find((o) => o.id === 'record');
  const live = s.outputs.find((o) => o.id === 'stream');
  els.recTime.textContent = formatDuration(rec?.seconds || 0);
  if (live) {
    const connecting = live.state !== 'live';
    els.livePill.classList.toggle('connecting', connecting);
    els.liveLabel.textContent = live.state === 'reconnecting' ? 'RECONNECTING' : connecting ? 'CONNECTING' : 'LIVE';
    els.liveTime.textContent = formatDuration(live.seconds || 0);
    els.liveStats.textContent = connecting
      ? ''
      : `${Math.round(live.kbps).toLocaleString()} kbps · ${live.dropped} dropped · ${live.encoder}`;
    els.livePill.title = live.error || '';
  }

  syncVerticalOutputs(s.outputs);

  // Source sizes and errors.
  let sizesChanged = false;
  const errors = new Map();
  let rescaled = false;
  for (const raw of s.sources) {
    const src = { ...raw, id: statusKey(raw.id) };
    const prev = state.sizes.get(src.id);
    if (!prev || prev.w !== src.width || prev.h !== src.height) {
      // A live source changed size (new camera mode, display resolution): keep its box on the
      // canvas the same by adjusting scale and crop.
      if (prev && prev.w > 0 && prev.h > 0 && src.width > 0 && src.height > 0) {
        const item = allItems().find((i) => i.id === src.id);
        if (item && !item.pendingFit && item.source.type !== 'text') {
          const kx = src.width / prev.w;
          const ky = src.height / prev.h;
          const t = item.transform;
          t.scaleX /= kx;
          t.scaleY /= ky;
          t.cropLeft *= kx;
          t.cropRight *= kx;
          t.cropTop *= ky;
          t.cropBottom *= ky;
          rescaled = true;
        }
      }
      if (src.width > 0 || !prev) state.sizes.set(src.id, { w: src.width, h: src.height });
      sizesChanged = true;
    }
    if (src.error) errors.set(src.id, src.error);
  }
  const errorsChanged = [...errors].join() !== [...state.errors].join();
  state.errors = errors;

  // Apply any pending "fit" now that the size is known.
  let fitted = false;
  // Imported OBS sources are placed with OBS's own maths once their size is known.
  for (const item of allItems()) {
    const size = item.pendingObs && sourceSize(item);
    if (size) {
      item.transform = window.ObsPlacement.placeItem(item.pendingObs, size);
      delete item.pendingObs;
      saveSoon();
      pushScene();
      if (item === selectedItem()) renderProps();
    }
  }
  // ...and a scene's own placement of a bundle source the same way.
  for (const holder of allItems()) {
    if (holder.source.type !== 'bundle' || !holder.overrides) continue;
    for (const child of bundleOf(holder)?.items || []) {
      const ov = holder.overrides[child.id];
      const size = ov?.pendingObs && sourceSize(child);
      if (size) {
        ov.transform = window.ObsPlacement.placeItem(ov.pendingObs, size);
        delete ov.pendingObs;
        saveSoon();
        pushScene();
      }
    }
  }
  for (const item of editableItems()) {
    if (item.pendingFit && sourceSize(item)) {
      fitItem(item, item.pendingFit);
      delete item.pendingFit;
      fitted = true;
    }
  }

  if (fitted || rescaled) changed();
  else if (sizesChanged || errorsChanged) {
    renderLists();
    renderProps();
    renderOverlay();
  }

  // An output can end by itself (disk full, file error): keep the buttons honest.
  const recRunning = Boolean(rec) && rec.state !== 'error' && rec.state !== 'stopped';
  if (!state.busy && state.recording !== recRunning) {
    state.recording = recRunning;
    renderControls();
  }
  const liveRunning = Boolean(live);
  if (!state.streamBusy && state.streaming !== liveRunning) {
    state.streaming = liveRunning;
    renderControls();
  }
  if (live?.state === 'reconnecting' && live.error && live.error !== state.lastShownError) {
    state.lastShownError = live.error;
    showMessage(`Stream: ${live.error} (retrying…)`, 'error');
  }
  if (s.lastError && s.lastError !== state.lastShownError) {
    state.lastShownError = s.lastError;
    showMessage(s.lastError, 'error');
  }
}
setInterval(pollStatus, 500);

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

function applyEngineInfo(gpu, startError) {
  state.ready = Boolean(gpu);
  if (gpu) {
    els.statGpu.textContent = `${gpu.adapter} · ${gpu.backend}`;
    els.banner.hidden = true;
  } else {
    els.statGpu.textContent = 'GPU —';
    els.banner.textContent = `The engine couldn't start: ${startError || 'unknown error'}`;
    els.banner.hidden = false;
  }
  renderControls();
}

(async function init() {
  const info = await window.studio.init();
  // CSS and labels that differ by system (macOS: no virtual camera yet, ⌘ instead of Ctrl).
  document.body.dataset.platform = info.platform;
  if (info.platform === 'darwin') {
    for (const el of document.querySelectorAll('[title*="Ctrl+"]')) el.title = el.title.replace(/Ctrl\+(?=[ZYQCVD])/g, '⌘');
  }
  state.settings = info.settings;
  state.crashedLastTime = Boolean(info.crashedLastTime);
  state.displays = info.displays || [];
  els.stage.style.aspectRatio = `${canvasW()} / ${canvasH()}`;
    els.stage.style.setProperty('--ar', String(canvasW() / canvasH()));

  if (!info.engine.loaded) {
    if (info.engine.packaged) {
      // An installed Metrr whose engine won't load: say what macOS / Windows said, so it can be fixed.
      els.banner.textContent = `Metrr Studio’s engine couldn’t start: ${info.engine.loadError || 'unknown error'}. Reinstalling may fix it; if not, send this message with Help → Report a problem.`;
    } else {
      els.banner.innerHTML = 'The native engine isn’t built yet. Run <code>npm run build:engine</code>, then restart the app.';
    }
    els.banner.hidden = false;
    els.engineTag.textContent = 'Engine not loaded';
    state.collection = info.collection || defaultCollection();
    if (!Array.isArray(state.collection.audio)) state.collection.audio = defaultAudio();
    renderLists();
    renderProps();
    renderMixer();
    renderControls();
    return;
  }

  els.engineTag.textContent = `Engine v${info.engine.version}`;
  state.collection = info.collection || defaultCollection();
  if (!state.collection.scenes?.length) state.collection = defaultCollection();
  if (!Array.isArray(state.collection.audio)) state.collection.audio = defaultAudio(); // from 1a
  // After a crash: pause exactly what Metrr was starting when it closed. With no record (older
  // builds), fall back to pausing App Audio, the usual suspect.
  const suspects = Array.isArray(info.crashSuspects) ? info.crashSuspects : [];
  state.pausedKeys = new Set(suspects.map((x) => x.key));
  state.crashSuspects = suspects;
  state.pausedAudio = new Set(state.crashedLastTime && !suspects.length ? state.collection.audio.filter((x) => x.kind === 'app').map((x) => x.id) : []);
  if (!state.collection.transition) state.collection.transition = defaultTransition(); // from 1c
  migrateSceneMixes(); // 0.10 scene mixes → 0.15 scene audio
  if (typeof historyReset === 'function') historyReset();
  applyEngineInfo(info.engine.gpu, info.engine.startError);
  window.studio.about().then((about) => ($('versionBadge').textContent = `v${about.version}`));
  [state.cameras, state.audioDevices, state.audioApps] = await Promise.all([
    window.studio.listCameras(),
    window.studio.listAudioDevices(),
    window.studio.listAudioApps(),
  ]);
  window.studio.listFonts().then((fonts) => {
    state.fonts = fonts;
    if (selectedItem()?.source.type === 'text') renderProps();
  });
  renderMixer();
  pushAudio();
  startStrataSync();

  const vr = info.vaultReport;
  if (vr && (vr.restored.length || vr.relinked.length)) {
    const names = [...vr.restored, ...vr.relinked].map(baseName);
    showMessage(`Restored ${names.length} missing file${names.length === 1 ? '' : 's'} from the vault: ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}`);
  } else if (vr && vr.missing.length) {
    showMessage(`${vr.missing.length} file${vr.missing.length === 1 ? ' is' : 's are'} missing and weren't backed up yet: ${vr.missing.slice(0, 3).map(baseName).join(', ')}`, 'error');
  }
  if (state.ready && !info.engine.captureSupported) {
    showMessage(`Display capture and recording aren't available on ${info.platform} yet; image and color sources work.`);
  }
  // After "Restart to update": say whether it went in (and why not, if it didn't).
  window.studio.updateResult?.().then((r) => {
    if (!r) return;
    if (r.ok) showMessage(`Updated to Metrr Studio ${r.version}.`);
    else showMessage(`The update to ${r.version} didn't install. ${r.detail} You can run the installer from Settings → About → Check for updates.`, 'error');
  });
  // Last, so it's the message you see.
  if (suspects.length) {
    const names = [...new Set(suspects.map((x) => `“${x.label}”`))];
    showMessage(`Metrr closed unexpectedly while starting ${names.slice(0, 10).join(', ')}${names.length > 10 ? ` and ${names.length - 10} more` : ''}. ${names.length === 1 ? 'It’s' : 'They’re'} paused for now: right-click a source (or use its mixer strip) to turn it back on, one at a time, to find the one that does it. To report it: Settings → About → Make a bug report.`, 'error');
  } else if (state.pausedAudio.size) {
    showMessage('Metrr closed unexpectedly last time, so App Audio is paused. Resume it from its mixer strip.', 'error');
  }

  changed();
})();
