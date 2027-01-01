// OBS Studio scene collection → Metrr scenes.
//
// Reads an OBS scene collection (%APPDATA%\obs-studio\basic\scenes\*.json, or the .json that comes
// with an overlay pack) and builds Metrr scenes, bundles, mixer strips and the transition.
//
//   - Scenes that are only ever nested inside other scenes (like "Overlays") become shared
//     bundles, so they can be edited in place from any scene; scenes that hold only audio (like
//     "Audio") become mixer strips, since Metrr's mixer is already global.
//   - Groups become bundles too.
//   - Positions use OBS's own maths (alignment, bounds, rotation, crop); where a source's size is
//     only known once it loads, the item carries `pendingObs` and is placed then.
//   - Files that moved (an Etsy pack made on someone else's PC) are found by name in the pack's
//     folder.

const fs = require('node:fs');
const path = require('node:path');

// --- Small helpers --------------------------------------------------------------

let counter = 0;
const uid = () => `obs${Date.now().toString(36)}${(counter++).toString(36)}`;

/** OBS packs colors as 0xAABBGGRR. */
function obsColor(value, alpha) {
  const v = Number(value) >>> 0;
  const r = v & 0xff;
  const g = (v >>> 8) & 0xff;
  const b = (v >>> 16) & 0xff;
  const a = alpha === undefined ? (v >>> 24) & 0xff : alpha;
  const hex = (n) => n.toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}${hex(a)}`;
}

const pct = (opacity) => Math.round((Math.max(0, Math.min(100, opacity ?? 100)) / 100) * 255);
const gainToDb = (g) => (g > 0 ? 20 * Math.log10(g) : -100);

/** "Title:Class:exe.exe" with ':' escaped as "#3A" → { title, process }. */
function parseWindowSpec(spec) {
  const parts = String(spec || '').split(':').map((p) => p.replace(/#3A/g, ':').replace(/#22/g, '#'));
  return { title: parts[0] || '', process: parts[2] || '' };
}

const { placeItem, rotate } = require('../shared/obs-placement');

/** A scene item's placement as a plain object (OBS keys vary a little between versions). */
function readPlacement(it) {
  return {
    pos: { x: it.pos?.x ?? 0, y: it.pos?.y ?? 0 },
    scale: { x: it.scale?.x ?? 1, y: it.scale?.y ?? 1 },
    rot: it.rot ?? 0,
    align: it.align ?? 5,
    boundsType: it.bounds_type ?? 0,
    boundsAlign: it.bounds_align ?? 0,
    bounds: it.bounds ? { x: it.bounds.x, y: it.bounds.y } : null,
    crop: { l: it.crop_left || 0, t: it.crop_top || 0, r: it.crop_right || 0, b: it.crop_bottom || 0 },
  };
}

/**
 * A child's placement inside a parent (nested scene or group) that is itself placed with
 * `parent` at natural size `parentSize`, flattened to canvas space.
 */
function composePlacement(child, parent, parentSize) {
  // The parent's own transform as an affine map from its local space to the canvas.
  const pt = placeItem({ ...parent, crop: { l: 0, t: 0, r: 0, b: 0 } }, parentSize);
  const center = { x: pt.x + (parentSize.w * pt.scaleX) / 2, y: pt.y + (parentSize.h * pt.scaleY) / 2 };
  const toCanvas = (p) => {
    const local = { x: (p.x - parentSize.w / 2) * pt.scaleX, y: (p.y - parentSize.h / 2) * pt.scaleY };
    const r = rotate(local, pt.rotation);
    return { x: center.x + r.x, y: center.y + r.y };
  };
  return {
    ...child,
    pos: toCanvas(child.pos),
    scale: { x: child.scale.x * pt.scaleX, y: child.scale.y * pt.scaleY },
    bounds: child.bounds ? { x: child.bounds.x * pt.scaleX, y: child.bounds.y * pt.scaleY } : null,
    rot: (child.rot || 0) + pt.rotation,
  };
}

// --- Finding files that moved -----------------------------------------------------

function makeRelinker(searchDirs) {
  let index = null;
  const build = () => {
    index = new Map();
    let budget = 20000;
    const walk = (dir, depth) => {
      if (depth > 6 || budget <= 0) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (--budget <= 0) return;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!e.name.startsWith('.') && e.name !== 'node_modules') walk(full, depth + 1);
        } else {
          const key = e.name.toLowerCase();
          if (!index.has(key)) index.set(key, full);
        }
      }
    };
    for (const d of searchDirs.filter(Boolean)) walk(d, 0);
  };
  return (file) => {
    if (!file) return { path: '', status: 'empty' };
    if (fs.existsSync(file)) return { path: file, status: 'ok' };
    if (!index) build();
    const name = String(file).split(/[\\/]/).pop().toLowerCase();
    const found = index.get(name);
    return found ? { path: found, status: 'relinked', from: file } : { path: file, status: 'missing' };
  };
}

// --- Audio --------------------------------------------------------------------------

const AUDIO_KINDS = {
  wasapi_input_capture: 'input',
  wasapi_output_capture: 'output',
  coreaudio_input_capture: 'input',
  coreaudio_output_capture: 'output',
  pulse_input_capture: 'input',
  pulse_output_capture: 'output',
  wasapi_process_output_capture: 'app',
  // OBS on macOS: ScreenCaptureKit audio (desktop audio; an app's audio becomes desktop audio too).
  sck_audio_capture: 'output',
};

/** A filter's colour (0xAABBGGRR) as #rrggbb. */
const filterColor = (v, fallback) => {
  if (!Number.isFinite(v)) return fallback;
  const n = v >>> 0;
  const hx = (x) => (x & 0xff).toString(16).padStart(2, '0');
  return `#${hx(n)}${hx(n >> 8)}${hx(n >> 16)}`;
};

/**
 * One OBS video filter → { effect } (a Metrr effect), or { why } it can't come over.
 * OBS keeps similarity / smoothness / spill as 1–1000 (defaults 400 / 80 / 100).
 */
function convertVideoFilter(f) {
  const s = f?.settings || {};
  const enabled = f?.enabled !== false;
  switch (f?.id) {
    case 'chroma_key_filter':
    case 'chroma_key_filter_v2': {
      const type = s.key_color_type || 'green';
      const color = type === 'blue' ? '#0000ff' : type === 'magenta' ? '#ff00ff' : type === 'custom' ? filterColor(s.key_color, '#00ff00') : '#00ff00';
      const v = (x, d) => Math.min(1, Math.max(0, (Number.isFinite(x) ? x : d) / 1000));
      return { effect: { kind: 'chromakey', enabled, p: [v(s.similarity, 400), v(s.smoothness, 80), v(s.spill, 100)], c: [color] } };
    }
    case 'clut_filter': {
      const file = String(s.image_path || '');
      if (!/\.cube$/i.test(file)) return { why: 'only .cube LUTs come over (this one is an image LUT)' };
      return { effect: { kind: 'lut', enabled, p: [Math.min(1, Math.max(0, Number.isFinite(s.clut_amount) ? s.clut_amount : 1))], c: [], file } };
    }
    // The obs-backgroundremoval plugin.
    case 'background_removal':
      return { effect: { kind: 'bgremove', enabled, p: [Math.min(0.95, Math.max(0.05, Number.isFinite(s.threshold) ? s.threshold : 0.5)), 0.15], c: [] } };
    default:
      return null;
  }
}

/** OBS audio filters → Metrr's filter chain (unsupported ones are reported). */
function convertFilters(filters, report, owner) {
  const out = {};
  for (const f of filters || []) {
    if (f.enabled === false) continue;
    const s = f.settings || {};
    const id = f.versioned_id || f.id;
    if (id === 'gain_filter') out.gainDb = (out.gainDb || 0) + (s.db ?? 0);
    else if (id.startsWith('noise_suppress_filter')) out.suppress = true;
    else if (id === 'noise_gate_filter') {
      out.gate = {
        enabled: true,
        thresholdDb: s.open_threshold ?? -26,
        attackMs: s.attack_time ?? 25,
        holdMs: s.hold_time ?? 200,
        releaseMs: s.release_time ?? 150,
      };
    } else if (id === 'compressor_filter') {
      out.compressor = {
        enabled: true,
        thresholdDb: s.threshold ?? -18,
        ratio: s.ratio ?? 10,
        attackMs: s.attack_time ?? 6,
        releaseMs: s.release_time ?? 60,
        makeupDb: s.output_gain ?? 0,
      };
    } else report.unsupported.push({ what: `${f.name || id} filter`, on: owner, why: 'this filter type isn’t in Metrr yet' });
  }
  return out;
}

// --- The converter ------------------------------------------------------------------

/**
 * @param {object} obs  parsed OBS scene collection
 * @param {object} env  { baseDir, canvas: {w,h}, displays, cameras, endpointNames: Map<id,name>, imageSize(path) }
 */
function convertObs(obs, env) {
  const report = {
    name: obs.name || 'OBS scenes',
    scenes: 0,
    bundles: 0,
    sources: 0,
    audio: 0,
    relinked: [],
    missing: [],
    unsupported: [],
    notes: [],
  };
  const notes = new Set();
  report.notes = { push: (n) => notes.add(n) };
  const canvas = env.canvas || { w: 1920, h: 1080 };
  // OBS's own canvas (saved by OBS 30+). A collection made at 2560×1440 is scaled to fit Metrr's
  // canvas, centred if the shapes differ, so everything keeps its place on screen.
  const obsCanvas = obs.resolution?.x > 0 && obs.resolution?.y > 0 ? { w: obs.resolution.x, h: obs.resolution.y } : { ...canvas };
  const rootK = Math.min(canvas.w / obsCanvas.w, canvas.h / obsCanvas.h);
  const root =
    obsCanvas.w === canvas.w && obsCanvas.h === canvas.h
      ? null
      : {
          pos: { x: (canvas.w - obsCanvas.w * rootK) / 2, y: (canvas.h - obsCanvas.h * rootK) / 2 },
          scale: { x: rootK, y: rootK },
          rot: 0,
          align: 5,
          boundsType: 0,
          boundsAlign: 0,
          bounds: null,
          crop: { l: 0, t: 0, r: 0, b: 0 },
        };
  const relink = makeRelinker([env.baseDir, ...(env.extraDirs || [])]);
  const seenFiles = new Set();
  const file = (p, owner) => {
    const r = relink(p);
    if (!seenFiles.has(p)) {
      seenFiles.add(p);
      if (r.status === 'relinked') report.relinked.push({ name: path.basename(r.path), owner });
      if (r.status === 'missing') report.missing.push({ path: p, owner });
    }
    return r.path;
  };

  const all = [...(obs.sources || []), ...(obs.groups || [])];
  const byName = new Map(all.map((s) => [s.name, s]));
  const byUuid = new Map(all.filter((s) => s.uuid).map((s) => [s.uuid, s]));
  const refOf = (it) => (it.source_uuid && byUuid.get(it.source_uuid)) || byName.get(it.name);
  const kindOf = (src) => src.versioned_id || src.id || '';
  const isScene = (src) => kindOf(src) === 'scene';
  const isGroup = (src) => kindOf(src) === 'group';
  const sceneItems = (src) => src.settings?.items || [];
  const isAudioOnly = (src) => {
    const items = sceneItems(src);
    return items.length > 0 && items.every((it) => {
      const ref = refOf(it);
      return ref && AUDIO_KINDS[kindOf(ref)];
    });
  };

  // Scene order as OBS shows it.
  const sceneSrcs = all.filter(isScene);
  const order = (obs.scene_order || []).map((o) => o.name);
  sceneSrcs.sort((a, b) => {
    const ia = order.indexOf(a.name);
    const ib = order.indexOf(b.name);
    return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib);
  });

  // Which scenes are used inside other scenes?
  const nestedIn = new Map();
  for (const sc of sceneSrcs) {
    for (const it of sceneItems(sc)) {
      const ref = refOf(it);
      if (ref && isScene(ref)) nestedIn.set(ref.name, (nestedIn.get(ref.name) || 0) + 1);
    }
  }
  const asBundle = (src) => env.nestedAsBundles !== false && nestedIn.has(src.name) && !isAudioOnly(src);

  // --- Audio strips (global devices, audio sources in scenes, audio-only scenes) ---
  const audio = [];
  const audioKeys = new Map();
  const addAudio = (src) => {
    const kind = AUDIO_KINDS[kindOf(src)];
    if (!kind) return null;
    const s = src.settings || {};
    let device = '';
    if (kind === 'app') {
      device = parseWindowSpec(s.window).process;
    } else if (s.device_id && s.device_id !== 'default') {
      device = env.endpointNames?.get(s.device_id) || '';
      if (!device) report.notes.push(`“${src.name}”: its audio device isn’t on this PC, so it uses the default device; pick one on its mixer strip.`);
    }
    const key = `${kind}|${device || src.name}`;
    if (audioKeys.has(key)) return audioKeys.get(key);
    const strip = {
      id: uid(),
      name: src.name,
      kind,
      device,
      volumeDb: Math.max(-60, Math.min(10, Math.round(gainToDb(src.volume ?? 1) * 10) / 10)),
      muted: Boolean(src.muted),
      tracks: (src.mixers ?? 1) & 0x3f || 1,
      filters: convertFilters(src.filters, report, src.name),
    };
    audio.push(strip);
    audioKeys.set(key, strip);
    return strip;
  };
  for (const key of Object.keys(obs)) {
    if (/^(Desktop|Aux)AudioDevice\d$/.test(key) && obs[key] && typeof obs[key] === 'object') addAudio(obs[key]);
  }
  report.audio = audio.length;

  // --- Sources → Metrr items ---
  const sizeHint = (src) => {
    const s = src.settings || {};
    switch (kindOf(src).replace(/_v\d+$/, '')) {
      case 'color_source':
        return { w: s.width || canvas.w, h: s.height || canvas.h };
      case 'browser_source':
        return { w: s.width || 800, h: s.height || 600 };
      case 'monitor_capture': {
        const d = env.displays?.[Math.max(0, (s.monitor ?? 0))] || env.displays?.[0];
        return d ? { w: d.width, h: d.height } : null;
      }
      case 'image_source':
        return s.file ? env.imageSize?.(file(s.file, src.name)) || null : null;
      default:
        return null;
    }
  };

  const textSource = (src, s, ft2) => {
    const font = s.font || {};
    const bold = Boolean((font.flags ?? 0) & 1);
    const italic = Boolean((font.flags ?? 0) & 2);
    if (ft2) {
      const c1 = obsColor(s.color1 ?? 0xffffffff);
      const c2 = obsColor(s.color2 ?? 0xffffffff);
      return {
        type: 'text', text: s.text || '', file: s.from_file ? file(s.text_file, src.name) : '', font: font.face || '',
        size: font.size || 32, bold, italic, color: c1, gradient: c1 !== c2 ? c2 : '',
        outline: s.outline ? 2 : 0, outlineColor: '#000000ff', shadow: Boolean(s.drop_shadow), shadowColor: '#000000aa',
        align: 'left', wrap: s.word_wrap ? s.custom_width || 0 : 0,
      };
    }
    return {
      type: 'text', text: s.text || '', file: s.read_from_file ? file(s.file, src.name) : '', font: font.face || '',
      size: font.size || 36, bold, italic,
      color: obsColor(s.color ?? 0xffffff, pct(s.opacity)),
      gradient: s.gradient ? obsColor(s.gradient_color ?? 0xffffff, pct(s.gradient_opacity)) : '',
      outline: s.outline ? s.outline_size || 2 : 0,
      outlineColor: obsColor(s.outline_color ?? 0, pct(s.outline_opacity)),
      shadow: false, shadowColor: '#000000aa',
      align: s.align === 'center' || s.align === 'right' ? s.align : 'left',
      wrap: s.extents && s.extents_wrap ? s.extents_cx || 0 : 0,
    };
  };

  /** One OBS source → Metrr { source, extra } or null (unsupported / audio). */
  const convertSource = (src) => {
    const s = src.settings || {};
    const id = kindOf(src).replace(/_v\d+$/, '');
    switch (id) {
      case 'image_source':
        return { source: { type: 'image', path: file(s.file, src.name) } };
      case 'slideshow': {
        const files = (s.files || []).map((f) => file(f.value, src.name)).filter(Boolean);
        return {
          source: { type: 'image', path: files[0] || '', paths: files.slice(1), interval: (s.slide_time || 8000) / 1000, shuffle: Boolean(s.randomize) },
          extra: { kind: 'slideshow' },
        };
      }
      case 'color_source':
        return { source: { type: 'color', color: obsColor(s.color ?? 0xffffffff), width: s.width || canvas.w, height: s.height || canvas.h } };
      case 'ffmpeg_source': {
        if (s.is_local_file === false) {
          report.unsupported.push({ what: src.name, on: 'Media source', why: 'network streams (URLs) aren’t supported in Media sources yet' });
          return null;
        }
        return {
          source: { type: 'media', paths: [file(s.local_file, src.name)], looping: Boolean(s.looping), restartOnShow: s.restart_on_activate !== false },
          audio: true,
        };
      }
      case 'vlc_source': {
        const paths = (s.playlist || []).map((p) => file(p.value, src.name)).filter(Boolean);
        return { source: { type: 'media', paths, looping: s.loop !== false, restartOnShow: false }, audio: true };
      }
      case 'browser_source':
        return {
          source: {
            type: 'browser', id: `page-${uid()}`,
            url: s.is_local_file ? file(s.local_file, src.name) : s.url || '',
            width: s.width || 800, height: s.height || 600, css: s.css || '',
            refreshWhenShown: Boolean(s.restart_when_active), shutdownWhenHidden: Boolean(s.shutdown), muted: false,
          },
        };
      case 'text_gdiplus':
        return { source: textSource(src, s, false) };
      case 'text_ft2_source':
        return { source: textSource(src, s, true) };
      case 'monitor_capture':
        return { source: { type: 'display', displayIndex: (env.displays?.[s.monitor ?? 0] || env.displays?.[0])?.index ?? 1 } };
      // OBS on macOS: "macOS Screen Capture" (ScreenCaptureKit) and the older "Display Capture".
      case 'screen_capture':
      case 'display_capture':
        if (s.type === 1 || s.type === 2) report.notes.push(`“${src.name}”: OBS captured a window or app here; it became a display capture. Switch it to Window capture in its properties.`);
        return { source: { type: 'display', displayIndex: (env.displays?.[s.display ?? 0] || env.displays?.[0])?.index ?? 1 } };
      // OBS on macOS: "Video Capture Device" (cameras and capture cards). Its device id is the
      // same AVFoundation id Metrr uses.
      case 'av_capture_input':
      case 'macos_avcapture': {
        const cam = env.cameras?.find((c) => c.id === s.device) || env.cameras?.find((c) => s.device_name && c.name === s.device_name);
        if (!cam) report.notes.push(`“${src.name}”: the camera “${s.device_name || 'unknown'}” isn’t connected; pick one in its properties.`);
        return { source: { type: 'camera', device: cam?.id || '', width: 1920, height: 1080, fps: 30, deactivateWhenHidden: true } };
      }
      case 'window_capture': {
        const w = parseWindowSpec(s.window);
        return { source: { type: 'window', title: w.title, process: w.process, cursor: s.cursor !== false }, appAudio: s.capture_audio ? w.process : '' };
      }
      case 'game_capture': {
        const w = parseWindowSpec(s.window);
        const specific = s.capture_mode === 'window' && w.process;
        if (s.capture_mode === 'hotkey') report.notes.push(`“${src.name}”: OBS’s “capture with hotkey” mode became “Any fullscreen game”.`);
        if (s.capture_audio && !specific) report.notes.push(`“${src.name}”: “Capture audio” needs a specific game window in Metrr; pick one, then tick “Capture its sound”.`);
        return { source: { type: 'game', mode: specific ? 'window' : 'auto', title: specific ? w.title : '', process: specific ? w.process : '', cursor: Boolean(s.capture_cursor) }, appAudio: s.capture_audio && specific ? w.process : '' };
      }
      case 'dshow_input': {
        const name = String(s.video_device_id || '').split(':')[0];
        const cam = env.cameras?.find((c) => c.name === name) || env.cameras?.find((c) => name && c.name.toLowerCase().includes(name.toLowerCase()));
        if (!cam) report.notes.push(`“${src.name}”: the camera “${name || 'unknown'}” isn’t connected; pick one in its properties.`);
        return { source: { type: 'camera', device: cam?.id || '', width: 1920, height: 1080, fps: 30, deactivateWhenHidden: Boolean(s.deactivate_when_not_showing ?? true) } };
      }
      default:
        if (AUDIO_KINDS[kindOf(src)]) return null;
        report.unsupported.push({ what: src.name, on: id || 'source', why: 'this source type isn’t in Metrr yet' });
        return null;
    }
  };

  const transformFor = (placement, src) => {
    const size = sizeHint(src);
    if (size) return { transform: placeItem(placement, size) };
    // Placed for real once the source loads and its size is known; until then, roughly right.
    return {
      transform: {
        x: placement.pos.x, y: placement.pos.y, scaleX: Math.abs(placement.scale.x), scaleY: Math.abs(placement.scale.y),
        rotation: placement.rot, cropLeft: placement.crop.l, cropTop: placement.crop.t, cropRight: placement.crop.r, cropBottom: placement.crop.b,
      },
      pendingObs: placement,
    };
  };

  // Video filters Metrr has (0.23): chroma key, Apply LUT (.cube) and the background-removal
  // plugin become effects on the source; the rest are listed as not brought over.
  const videoEffects = new Map(); // source → effects
  for (const src of all) {
    if (AUDIO_KINDS[kindOf(src)]) continue;
    const fx = [];
    for (const f of src.filters || []) {
      const e = convertVideoFilter(f);
      if (e?.effect) fx.push(e.effect);
      else report.unsupported.push({ what: `${f.name || f.id} filter`, on: src.name, why: e?.why || 'this video filter isn’t in Metrr yet' });
    }
    if (fx.length) videoEffects.set(src, fx);
  }

  const bundles = [];
  const bundleFor = new Map(); // key -> bundle

  /** Build Metrr items for an OBS scene's (or group's) items, flattening into canvas space. */
  const buildItems = (items, parent, depth) => {
    const out = [];
    for (const it of items) {
      const ref = refOf(it);
      if (!ref) continue;
      let placement = readPlacement(it);
      if (parent) placement = composePlacement(placement, parent.placement, parent.size);
      else if (root) placement = composePlacement(placement, root, obsCanvas);
      if (Math.sign(it.scale?.x ?? 1) < 0 || Math.sign(it.scale?.y ?? 1) < 0) {
        report.notes.push(`“${it.name}” was flipped in OBS; flipping isn’t in Metrr yet, so it comes in unflipped.`);
      }

      if (isScene(ref) || isGroup(ref)) {
        if (depth > 5) continue;
        if (isScene(ref) && isAudioOnly(ref)) {
          for (const child of sceneItems(ref)) {
            const c = refOf(child);
            if (c) addAudio(c);
          }
          continue;
        }
        const size = isGroup(ref)
          ? { w: ref.settings?.cx || canvas.w, h: ref.settings?.cy || canvas.h }
          : { w: ref.settings?.custom_size ? ref.settings.cx : obsCanvas.w, h: ref.settings?.custom_size ? ref.settings.cy : obsCanvas.h };
        const children = buildItems(sceneItems(ref), { placement, size }, depth + 1);
        if (isScene(ref) && !asBundle(ref)) {
          // Nested scene kept as a scene reference (when bundles are off).
          out.push({ id: uid(), name: ref.name, source: { type: 'scene', sceneName: ref.name }, transform: defaultTransform(), visible: it.visible !== false, locked: Boolean(it.locked) });
          continue;
        }
        // One bundle per nested scene, however many scenes use it. A scene that places it
        // differently (OBS: the nested scene moved or scaled) keeps that as its own placement of
        // the bundle's sources (Metrr's per-scene positions), instead of a second copy.
        const key = ref.uuid || ref.name;
        let bundle = bundleFor.get(key);
        const holder = { id: uid(), name: ref.name, source: { type: 'bundle', bundleId: '' }, transform: defaultTransform(), visible: it.visible !== false, locked: Boolean(it.locked) };
        if (!bundle) {
          bundle = { id: `bundle-${uid()}`, name: ref.name, items: children, placementKey: JSON.stringify(placement) };
          bundleFor.set(key, bundle);
          bundles.push(bundle);
        } else if (bundle.placementKey !== JSON.stringify(placement)) {
          holder.overrides = {};
          bundle.items.forEach((child, i) => {
            const here = children[i];
            if (!here) return;
            const ov = { transform: here.transform, visible: here.visible };
            if (here.pendingObs) ov.pendingObs = here.pendingObs;
            holder.overrides[child.id] = ov;
          });
        }
        holder.name = bundle.name;
        holder.source.bundleId = bundle.id;
        out.push(holder);
        continue;
      }

      if (AUDIO_KINDS[kindOf(ref)]) {
        addAudio(ref);
        continue;
      }
      const converted = convertSource(ref);
      if (!converted) continue;
      const placed = transformFor(placement, ref);
      const item = {
        id: uid(),
        name: ref.name,
        source: converted.source,
        ...converted.extra,
        transform: placed.transform,
        visible: it.visible !== false,
        locked: Boolean(it.locked),
      };
      if (placed.pendingObs) item.pendingObs = placed.pendingObs;
      if (videoEffects.has(ref)) item.effects = videoEffects.get(ref).map((e) => ({ ...e, p: [...e.p], c: [...e.c] }));
      // OBS's "Capture audio" on a window/game capture → an App Audio strip for that app.
      if (converted.appAudio) {
        const key = `app|${converted.appAudio}`;
        if (!audioKeys.has(key)) {
          const strip = {
            id: uid(),
            name: ref.name,
            kind: 'app',
            device: converted.appAudio,
            volumeDb: Math.max(-60, Math.min(10, Math.round(gainToDb(ref.volume ?? 1) * 10) / 10)),
            muted: Boolean(ref.muted),
            tracks: (ref.mixers ?? 1) & 0x3f || 1,
            filters: convertFilters(ref.filters, report, ref.name),
          };
          audio.push(strip);
          audioKeys.set(key, strip);
        }
      }
      if (converted.audio) {
        item.audio = {
          volumeDb: Math.max(-60, Math.min(10, Math.round(gainToDb(ref.volume ?? 1) * 10) / 10)),
          muted: Boolean(ref.muted),
          tracks: (ref.mixers ?? 1) & 0x3f || 1,
        };
      }
      report.sources += 1;
      out.push(item);
    }
    return out;
  };

  const scenes = [];
  const sceneIdByName = new Map();
  for (const src of sceneSrcs) {
    const nestedOnly = nestedIn.has(src.name);
    if (isAudioOnly(src)) {
      for (const it of sceneItems(src)) {
        const ref = refOf(it);
        if (ref) addAudio(ref);
      }
      if (nestedOnly) continue; // an "Audio" scene: its devices are now mixer strips
    }
    if (asBundle(src) && !env.keepNestedScenes) continue; // lives on as a bundle
    const id = uid();
    sceneIdByName.set(src.name, id);
    scenes.push({ id, name: src.name, items: buildItems(sceneItems(src), null, 0) });
  }
  // Scene references (bundles off) point at the new scene ids.
  for (const sc of scenes) {
    for (const it of sc.items) {
      if (it.source.type === 'scene') it.source = { type: 'scene', sceneId: sceneIdByName.get(it.source.sceneName) || '' };
    }
  }
  report.scenes = scenes.length;
  report.bundles = bundles.length;
  report.audio = audio.length;

  // Transition
  let transition = null;
  const current = (obs.transitions || []).find((t) => t.name === obs.current_transition) || null;
  const tid = current ? current.versioned_id || current.id : obs.current_transition === 'Cut' ? 'cut_transition' : 'fade_transition';
  const kinds = { cut_transition: 'cut', fade_transition: 'fade', slide_transition: 'slide', swipe_transition: 'swipe', obs_stinger_transition: 'stinger' };
  if (kinds[tid]) {
    const ts = current?.settings || {};
    transition = {
      kind: kinds[tid],
      direction: ts.direction || 'left',
      durationMs: obs.transition_duration || 300,
      stingerPath: tid === 'obs_stinger_transition' ? file(ts.path, 'Stinger transition') : '',
      stingerPointMs: ts.transition_point ?? 500,
    };
  } else if (tid) {
    report.unsupported.push({ what: current?.name || tid, on: 'transition', why: 'that transition type isn’t in Metrr yet, so Fade is used' });
  }

  report.notes = [...notes];
  const currentScene = scenes.find((s) => s.name === obs.current_scene) || scenes[0];
  for (const b of bundles) delete b.placementKey;
  if (root) {
    report.notes.unshift(`Your OBS canvas was ${obsCanvas.w}×${obsCanvas.h}; everything was scaled to fit Metrr’s ${canvas.w}×${canvas.h}. To match OBS exactly, set Canvas to ${obsCanvas.w}×${obsCanvas.h} in Settings before importing.`);
  }
  return { collection: { scenes, bundles, audio, transition, currentSceneId: currentScene?.id }, report };
}

function defaultTransform() {
  return { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, cropLeft: 0, cropTop: 0, cropRight: 0, cropBottom: 0 };
}

/** OBS scene collections on this PC (Windows: %APPDATA%\obs-studio\basic\scenes). */
function findObsCollections(appData) {
  const dir = path.join(appData || '', 'obs-studio', 'basic', 'scenes');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map((n) => {
      const full = path.join(dir, n);
      try {
        const data = JSON.parse(fs.readFileSync(full, 'utf8'));
        const scenes = (data.sources || []).filter((s) => (s.versioned_id || s.id) === 'scene').length;
        return { path: full, name: data.name || n.replace(/\.json$/i, ''), scenes, modified: fs.statSync(full).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.modified - a.modified);
}

/** Endpoint ids used by audio sources in the collection (to resolve to device names). */
function endpointIds(obs) {
  const ids = new Set();
  const visit = (src) => {
    const id = src?.settings?.device_id;
    if (id && id !== 'default' && /^(wasapi|coreaudio|pulse)_/.test(src.versioned_id || src.id || '')) ids.add(id);
  };
  for (const s of obs.sources || []) visit(s);
  for (const key of Object.keys(obs)) if (/^(Desktop|Aux)AudioDevice\d$/.test(key)) visit(obs[key]);
  return [...ids];
}

module.exports = { convertObs, placeItem, composePlacement, readPlacement, obsColor, parseWindowSpec, findObsCollections, endpointIds };
