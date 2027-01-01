// Streamer extras: effects on sources (shaders, masks, stroke/glow/shadow, blur, retro, noise),
// the Gradient and Noise sources, show/hide animations, the vertical canvas, and the Features
// switches that turn whole families off to save GPU time.
//
// Loaded after renderer.js and uses its helpers (state, $, changed, selectedItem, …).

const FX = window.EffectsCatalog;

// ---------------------------------------------------------------------------
// Features (Settings → Features)
// ---------------------------------------------------------------------------

/** Is this family switched on? (All are, until turned off.) */
const featureOn = (family) => FX.isOn(state.settings?.features, family);

const GENERATORS = { gradient: 'gradient', noise: 'noise' };
const isGenerator = (item) => Boolean(GENERATORS[item?.source?.type]);

/** Natural size of a generated source (it's as big as you set it). */
function generatorSize(item) {
  return isGenerator(item) ? { w: item.source.width, h: item.source.height } : null;
}

function newGeneratorItem(kind) {
  const fx = FX.make(kind);
  delete fx.enabled;
  const name = kind === 'gradient' ? 'Gradient' : 'Noise';
  return makeItem(name, { type: kind, width: canvasW(), height: canvasH(), fx });
}

/**
 * The engine's view of an item's extras: effects (with the generator first for Gradient / Noise
 * sources), animations and vertical placement. Families switched off are left out, so the
 * engine never builds their shaders.
 */
function engineExtras(item, flatId) {
  const features = state.settings?.features;
  const out = {};
  const list = [];
  if (isGenerator(item)) list.push({ ...item.source.fx, kind: item.source.type, enabled: true });
  list.push(...(item.effects || []));
  const effects = FX.forEngine(list, features);
  // Masks point at another source in the same scene (or bundle): same id prefix as this item.
  const prefix = flatId.slice(0, flatId.lastIndexOf('~') + 1);
  for (const e of effects) if (e.mask) e.mask = prefix + e.mask;
  if (effects.length) out.effects = effects;
  if (featureOn('move')) {
    if (item.showAnim?.kind) out.showAnim = { kind: item.showAnim.kind, ms: clamp(Number(item.showAnim.ms) || 400, 50, 5000) };
    if (item.hideAnim?.kind) out.hideAnim = { kind: item.hideAnim.kind, ms: clamp(Number(item.hideAnim.ms) || 400, 50, 5000) };
  }
  if (item.vertical) out.vertical = { transform: item.vertical.transform || defaultTransform(), visible: item.vertical.visible !== false };
  if (item.hideOnMain) out.mainHidden = true;
  return out;
}

/** The engine source for an item (Gradient / Noise are a clear colour the effects paint on). */
function engineSourceOf(item) {
  if (isGenerator(item)) return { type: 'color', color: '#00000000', width: Math.max(2, item.source.width | 0), height: Math.max(2, item.source.height | 0) };
  return engineSource(item.source);
}

/** Generated sources whose family is off aren't sent at all. */
const engineSkips = (item) => isGenerator(item) && !featureOn(GENERATORS[item.source.type]);

function renderFeatures() {
  const box = $('featList');
  if (!box) return;
  const f = state.settings.features || {};
  box.innerHTML = '';
  for (const [key, fam] of Object.entries(FX.FAMILIES)) {
    const row = document.createElement('label');
    row.className = 'feat-row';
    row.innerHTML = `<input type="checkbox" /><span class="feat-text"><span class="feat-name"></span><span class="feat-desc"></span></span><span class="feat-use"></span>`;
    row.querySelector('input').checked = f[key] !== false;
    row.querySelector('.feat-name').textContent = fam.name;
    row.querySelector('.feat-desc').textContent = fam.desc;
    const uses = usesOfFamily(key);
    row.querySelector('.feat-use').textContent = uses ? `${uses} in use` : '';
    row.querySelector('input').addEventListener('change', (e) => setFeature(key, e.target.checked));
    box.appendChild(row);
  }
  const allOff = Object.keys(FX.FAMILIES).every((k) => f[k] === false);
  $('featAll').textContent = allOff ? 'Turn all extras back on' : 'Turn all extras off';
}

/** How many sources use a family (shown beside its switch). */
function usesOfFamily(family) {
  let n = 0;
  for (const item of allItems()) {
    if (isGenerator(item) && GENERATORS[item.source.type] === family) n++;
    else if ((item.effects || []).some((fx) => FX.EFFECTS[fx.kind]?.family === family)) n++;
    else if (family === 'move' && (item.showAnim?.kind || item.hideAnim?.kind)) n++;
  }
  if (family === 'move') n += state.collection.scenes.filter((s) => s.transition === 'move').length + (state.collection.transition?.kind === 'move' ? 1 : 0);
  return n;
}

async function setFeature(key, on) {
  const features = { ...(state.settings.features || {}) };
  if (on) delete features[key];
  else features[key] = false;
  await saveFeatures(features);
}

async function saveFeatures(features) {
  const res = await window.studio.updateSettings({ features });
  state.settings = res.settings;
  renderFeatures();
  changed();
}

$('featAll')?.addEventListener('click', () => {
  const f = state.settings.features || {};
  const allOff = Object.keys(FX.FAMILIES).every((k) => f[k] === false);
  saveFeatures(allOff ? {} : Object.fromEntries(Object.keys(FX.FAMILIES).map((k) => [k, false])));
});

// ---------------------------------------------------------------------------
// Properties: Effects, animations, vertical placement
// ---------------------------------------------------------------------------

const fxOpen = new Set(); // `${itemId}|${index}` of effects shown expanded
let extrasSig = '';

/** One setting's control. `get`/`set` read and write the value. */
function paramControl(def, get, set) {
  const wrap = document.createElement('label');
  wrap.className = `fxp fxp-${def.type}`;
  if (def.hint) wrap.title = def.hint;
  const name = document.createElement('span');
  name.className = 'fxp-name';
  name.textContent = def.label;
  wrap.appendChild(name);
  let input;
  if (def.type === 'select') {
    input = document.createElement('select');
    def.options.forEach((o, i) => input.insertAdjacentHTML('beforeend', `<option value="${i}">${escapeHtml(o)}</option>`));
    input.value = String(get());
    input.addEventListener('change', () => set(Number(input.value), true));
  } else if (def.type === 'check') {
    input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(get());
    input.addEventListener('change', () => set(input.checked ? 1 : 0, true));
  } else {
    input = document.createElement('input');
    input.type = 'range';
    Object.assign(input, { min: def.min, max: def.max, step: def.step });
    input.value = String(get());
    const out = document.createElement('span');
    out.className = 'fxp-val mono';
    const show = () => (out.textContent = `${fmt(Number(input.value), def.step)}${def.unit ? ` ${def.unit}` : ''}`);
    show();
    input.addEventListener('input', () => {
      show();
      set(Number(input.value), false);
    });
    input.addEventListener('change', () => set(Number(input.value), true));
    // Double-click a slider: back to its default.
    input.addEventListener('dblclick', () => {
      input.value = String(def.def);
      show();
      set(def.def, true);
    });
    wrap.appendChild(input);
    wrap.appendChild(out);
    return wrap;
  }
  wrap.appendChild(input);
  return wrap;
}

const fmt = (v, step) => (step >= 1 ? String(Math.round(v)) : v.toFixed(step >= 0.1 ? 1 : 2));

/** The settings of one effect (or a generated source), honouring "only when" conditions. */
function paramsPanel(def, holder, onChange) {
  const panel = document.createElement('div');
  panel.className = 'fx-params';
  holder.p ||= def.params.map((d) => d.def);
  const build = () => {
    panel.innerHTML = '';
    def.params.forEach((d, i) => {
      if (d.when && !d.when(holder.p)) return;
      panel.appendChild(paramControl(d, () => holder.p[i] ?? d.def, (v, done) => {
        holder.p[i] = v;
        onChange(done);
        // A choice can show or hide other settings (mask type, number of colours…).
        if (done && (d.type !== 'range' || def.colorCount)) build();
      }));
    });
    const colors = def.colors || [];
    const count = def.colorCount ? def.colorCount(holder.p) : colors.length;
    if (count) {
      holder.c ||= colors.map((x) => x.def);
      const row = document.createElement('div');
      row.className = 'fx-colors';
      colors.slice(0, count).forEach((cd, i) => {
        const l = document.createElement('label');
        l.className = 'fx-color';
        l.innerHTML = `<input type="color" /><span></span>`;
        const inp = l.querySelector('input');
        inp.value = (holder.c[i] || cd.def).slice(0, 7);
        l.querySelector('span').textContent = cd.label;
        inp.addEventListener('input', () => {
          holder.c[i] = inp.value;
          onChange(false);
        });
        inp.addEventListener('change', () => onChange(true));
        row.appendChild(l);
      });
      panel.appendChild(row);
    }
    if (def.maskSource && holder.p[0] >= 2) panel.appendChild(maskSourcePicker(holder, onChange));
    if (def.adjust && holder.p[14] === 1) {
      holder.adjust ||= FX.ADJUST.map((d) => d.def);
      const sub = document.createElement('div');
      sub.className = 'fx-sub';
      FX.ADJUST.forEach((d, i) => sub.appendChild(paramControl(d, () => holder.adjust[i], (v) => {
        holder.adjust[i] = v;
        onChange(false);
      })));
      panel.appendChild(sub);
    }
    if (holder.kind === 'custom') panel.appendChild(codeEditor(holder, onChange));
    if (def.lutFile) panel.appendChild(lutPicker(holder, onChange));
  };
  build();
  return panel;
}

/** LUT effect: the .cube file. */
function lutPicker(fx, onChange) {
  const box = document.createElement('div');
  box.className = 'fx-sub';
  box.innerHTML = '<div class="fxp fxp-select"><span class="fxp-name">File</span><span class="fx-lut-name"></span><button class="btn small">Choose…</button></div>';
  const name = box.querySelector('.fx-lut-name');
  const show = () => {
    name.textContent = fx.file ? baseName(fx.file) : 'No LUT chosen';
    name.title = fx.file || '';
  };
  show();
  box.querySelector('button').addEventListener('click', async () => {
    const [f] = (await window.studio.pickFiles('lut', false)) || [];
    if (!f) return;
    fx.file = f;
    show();
    onChange(true);
  });
  return box;
}

function maskSourcePicker(fx, onChange) {
  const l = document.createElement('label');
  l.className = 'fxp fxp-select';
  l.innerHTML = '<span class="fxp-name">Source</span><select></select>';
  const sel = l.querySelector('select');
  const self = selectedItem();
  sel.insertAdjacentHTML('beforeend', '<option value="">Choose a source…</option>');
  for (const it of containerOf(self)) {
    if (it.id === raw(self).id || it.source.type === 'bundle' || it.source.type === 'scene') continue;
    sel.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(it.id)}">${escapeHtml(it.name)}${it.visible ? '' : ' (hidden)'}</option>`);
  }
  sel.value = fx.mask || '';
  sel.addEventListener('change', () => {
    fx.mask = sel.value;
    onChange(true);
  });
  const note = document.createElement('div');
  note.className = 'fx-note';
  note.textContent = 'Tip: hide the mask source (eye icon) so only its shape is used.';
  const box = document.createElement('div');
  box.className = 'fx-sub';
  box.append(l, note);
  return box;
}

function codeEditor(fx, onChange) {
  const box = document.createElement('div');
  box.className = 'fx-code';
  box.innerHTML = `<textarea spellcheck="false" rows="6"></textarea><div class="fx-code-row"><button class="btn small">Apply</button><span class="fx-code-err"></span></div>`;
  const ta = box.querySelector('textarea');
  ta.value = fx.code || '';
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      ta.setRangeText('    ', ta.selectionStart, ta.selectionEnd, 'end');
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) box.querySelector('button').click();
    e.stopPropagation(); // typing here mustn't trigger hotkeys or delete the source
  });
  box.querySelector('button').addEventListener('click', async () => {
    fx.code = ta.value;
    onChange(true);
    box.querySelector('.fx-code-err').textContent = 'Checking…';
    const err = await window.studio.checkShader?.(ta.value).catch(() => null);
    box.querySelector('.fx-code-err').textContent = err ? err : 'Running.';
    box.querySelector('.fx-code-err').classList.toggle('bad', Boolean(err));
  });
  return box;
}

/** Effects + animation + vertical, under the source's other properties. */
function renderExtras(item) {
  const box = $('pExtras');
  if (!box) return;
  const kind = itemKind(item);
  const layer = kind === 'bundle' || kind === 'scene';
  box.hidden = layer;
  if (layer) return;
  const r = raw(item);
  r.effects ||= [];
  const sig = JSON.stringify([r.id, r.effects.map((f) => [f.kind, f.enabled]), [...fxOpen], state.settings.features, verticalInUse(), Boolean(item.vertical), item.vertical?.visible, Boolean(r.hideOnMain), isGenerator(item)]);
  // Same layout as last time: leave the controls alone (rebuilding would break a slider drag).
  if (sig === extrasSig && box.childElementCount) {
    syncVerticalFields(item);
    return;
  }
  extrasSig = sig;
  box.innerHTML = '';
  if (isGenerator(item)) box.appendChild(generatorSection(item));
  box.appendChild(effectsSection(r));
  if (featureOn('move')) box.appendChild(animSection(r));
  if (verticalInUse()) box.appendChild(verticalSection(item));
}

function section(title, hint) {
  const s = document.createElement('div');
  s.className = 'x-sec';
  s.innerHTML = `<div class="x-head"><span class="x-title"></span><span class="x-hint"></span><span class="x-tools"></span></div><div class="x-body"></div>`;
  s.querySelector('.x-title').textContent = title;
  s.querySelector('.x-hint').textContent = hint || '';
  return s;
}

function generatorSection(item) {
  const type = item.source.type;
  const def = FX.EFFECTS[type];
  const s = section(def.name, featureOn(GENERATORS[type]) ? '' : 'Off in Settings → Features');
  const body = s.querySelector('.x-body');
  const size = document.createElement('div');
  size.className = 'fx-size';
  size.innerHTML = `<label class="fxp"><span class="fxp-name">Width</span><input type="number" min="2" max="7680" /></label><label class="fxp"><span class="fxp-name">Height</span><input type="number" min="2" max="7680" /></label>`;
  const [w, h] = size.querySelectorAll('input');
  w.value = item.source.width;
  h.value = item.source.height;
  const setSize = () => {
    item.source = { ...item.source, width: clamp(Number(w.value) || 2, 2, 7680), height: clamp(Number(h.value) || 2, 2, 7680) };
    changed({ props: false });
  };
  w.addEventListener('change', setSize);
  h.addEventListener('change', setSize);
  body.appendChild(size);
  item.source.fx ||= FX.make(type);
  body.appendChild(paramsPanel(def, item.source.fx, (done) => changed({ props: false, lists: false })));
  return s;
}

function effectsSection(item) {
  const s = section('Effects', item.effects.length ? '' : 'Glow, masks, blur, shaders, retro looks…');
  const add = document.createElement('button');
  add.className = 'btn small';
  add.textContent = '+ Add effect';
  add.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = add.getBoundingClientRect();
    showContextMenu(r.left, r.bottom + 4, effectMenu(item));
  });
  s.querySelector('.x-tools').appendChild(add);
  const body = s.querySelector('.x-body');
  item.effects.forEach((fx, i) => body.appendChild(effectRow(item, fx, i)));
  return s;
}

function effectMenu(item) {
  return FX.MENU.map(([group, kinds]) => {
    const fam = FX.EFFECTS[kinds[0]].family;
    const off = fam && !featureOn(fam);
    return {
      label: group,
      hint: off ? 'off' : '',
      submenu: kinds.map((k) => ({
        label: FX.EFFECTS[k].name,
        hint: '',
        disabled: off,
        action: () => {
          item.effects.push(FX.make(k));
          fxOpen.add(`${item.id}|${item.effects.length - 1}`);
          changed();
        },
      })),
    };
  });
}

function effectRow(item, fx, i) {
  const def = FX.EFFECTS[fx.kind];
  const key = `${item.id}|${i}`;
  const open = fxOpen.has(key);
  const off = def?.family && !featureOn(def.family);
  const row = document.createElement('div');
  row.className = `fx-row${fx.enabled ? '' : ' disabled'}${off ? ' family-off' : ''}`;
  row.innerHTML = `
    <div class="fx-head">
      <input type="checkbox" class="fx-on" title="On / off" />
      <button class="fx-name"><span class="fx-caret">${open ? '▾' : '▸'}</span><span class="fx-label"></span></button>
      <span class="fx-tag"></span>
      <button class="icon-btn tiny" data-act="up" title="Move up (runs earlier)"><svg viewBox="0 0 16 16"><path d="M8 13V3M4 7l4-4 4 4"/></svg></button>
      <button class="icon-btn tiny" data-act="down" title="Move down (runs later)"><svg viewBox="0 0 16 16"><path d="M8 3v10M4 9l4 4 4-4"/></svg></button>
      <button class="icon-btn tiny" data-act="del" title="Remove">${ICONS.close}</button>
    </div>`;
  row.querySelector('.fx-label').textContent = def?.name || fx.kind;
  row.querySelector('.fx-tag').textContent = off ? 'Off in Features' : '';
  const on = row.querySelector('.fx-on');
  on.checked = fx.enabled !== false;
  on.addEventListener('change', () => {
    fx.enabled = on.checked;
    changed();
  });
  row.querySelector('.fx-name').addEventListener('click', () => {
    if (open) fxOpen.delete(key);
    else fxOpen.add(key);
    renderProps();
  });
  row.querySelector('[data-act="up"]').disabled = i === 0;
  row.querySelector('[data-act="down"]').disabled = i === item.effects.length - 1;
  row.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const list = item.effects;
    // Open / closed follows the effect, not its slot.
    const wasOpen = new Set(list.filter((f, j) => fxOpen.has(`${item.id}|${j}`)));
    if (act === 'del') list.splice(i, 1);
    if (act === 'up' && i > 0) [list[i - 1], list[i]] = [list[i], list[i - 1]];
    if (act === 'down' && i < list.length - 1) [list[i + 1], list[i]] = [list[i], list[i + 1]];
    for (const k of [...fxOpen]) if (k.startsWith(`${item.id}|`)) fxOpen.delete(k);
    list.forEach((f, j) => wasOpen.has(f) && fxOpen.add(`${item.id}|${j}`));
    changed();
  });
  if (open && def) {
    const desc = document.createElement('div');
    desc.className = 'fx-desc';
    desc.textContent = def.desc;
    row.appendChild(desc);
    row.appendChild(paramsPanel(def, fx, () => changed({ props: false, lists: false })));
  }
  return row;
}

const ANIMS = [
  ['', 'None'],
  ['fade', 'Fade'],
  ['zoom', 'Zoom'],
  ['pop', 'Pop'],
  ['slide-left', 'Slide from left'],
  ['slide-right', 'Slide from right'],
  ['slide-up', 'Slide from top'],
  ['slide-down', 'Slide from bottom'],
];

function animSection(item) {
  const s = section('Show / hide animation', 'Plays when you toggle the eye, a hotkey or the Stream Deck shows or hides it');
  const body = s.querySelector('.x-body');
  body.classList.add('x-grid');
  for (const [field, label] of [['showAnim', 'When shown'], ['hideAnim', 'When hidden']]) {
    const l = document.createElement('label');
    l.className = 'fxp fxp-select';
    l.innerHTML = `<span class="fxp-name"></span><select></select><input type="number" min="50" max="5000" step="50" title="Length (ms)" />`;
    l.querySelector('.fxp-name').textContent = label;
    const sel = l.querySelector('select');
    const ms = l.querySelector('input');
    for (const [v, n] of ANIMS) sel.insertAdjacentHTML('beforeend', `<option value="${v}">${field === 'hideAnim' ? n.replace('from', 'to') : n}</option>`);
    sel.value = item[field]?.kind || '';
    ms.value = item[field]?.ms || 400;
    ms.disabled = !sel.value;
    const apply = () => {
      item[field] = sel.value ? { kind: sel.value, ms: clamp(Number(ms.value) || 400, 50, 5000) } : null;
      ms.disabled = !sel.value;
      changed({ props: false, lists: false });
    };
    sel.addEventListener('change', apply);
    ms.addEventListener('change', apply);
    body.appendChild(l);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Vertical canvas (Shorts / TikTok / Reels)
// ---------------------------------------------------------------------------

const verticalOn = () => Boolean(state.collection?.vertical?.enabled);
/** The vertical canvas is in use: its pane is on, or it goes to Twitch with Dual Format. */
const verticalInUse = () => verticalOn() || Boolean(state.settings?.stream?.enhanced && state.settings?.stream?.dualFormat);
/** Which canvases an item shows on: 'both', 'main' or 'vertical'. */
const showOn = (r) => (r.hideOnMain ? 'vertical' : r.vertical?.visible === false ? 'main' : 'both');
window.showOn = showOn;
const vSize = () => {
  const v = state.collection?.vertical || {};
  return { w: v.width || 1080, h: v.height || 1920 };
};

/** Where an item sits on the vertical canvas: its own place, or the main layout fitted to the width. */
function verticalTransform(item) {
  if (item.vertical?.transform) return item.vertical.transform;
  const { w: vw, h: vh } = vSize();
  const s = vw / canvasW();
  const t = item.transform;
  return { ...t, x: t.x * s, y: t.y * s + (vh - canvasH() * s) / 2, scaleX: t.scaleX * s, scaleY: t.scaleY * s };
}

function verticalSection(item) {
  const s = section('Vertical canvas', item.vertical ? 'Placed on its own' : 'Follows the main layout, fitted to the width');
  const body = s.querySelector('.x-body');
  const r = raw(item);
  // Which canvases it's on: both, the main one only, or the vertical one only (an image just for
  // mobile viewers, say).
  const where = document.createElement('div');
  where.className = 'seg show-on';
  where.title = 'Show this source on both canvases, or only one';
  for (const [k, label] of [['both', 'Both canvases'], ['main', 'Main only'], ['vertical', 'Vertical only']]) {
    const b = document.createElement('button');
    b.className = `btn small${showOn(r) === k ? ' on' : ''}`;
    b.dataset.showOn = k;
    b.textContent = label;
    b.addEventListener('click', () => setShowOn(r, k));
    where.appendChild(b);
  }
  body.appendChild(where);
  const presets = document.createElement('div');
  presets.className = 'btn-row';
  for (const [k, label, title] of [
    ['fill', 'Fill', 'Cover the whole vertical canvas (cropped at the sides)'],
    ['fit', 'Fit width', 'Full width, centred top to bottom'],
    ['top', 'Top half', 'Fill the top half (gameplay)'],
    ['bottom', 'Bottom half', 'Fill the bottom half (camera)'],
    ['follow', 'Follow main', 'Use the main layout, fitted to the width'],
  ]) {
    const b = document.createElement('button');
    b.className = 'btn small';
    b.textContent = label;
    b.title = title;
    b.addEventListener('click', () => verticalPreset(r, k));
    presets.appendChild(b);
  }
  body.appendChild(presets);
  const fields = document.createElement('div');
  fields.className = 'fx-size';
  fields.innerHTML = ['X', 'Y', 'Width', 'Height'].map((n) => `<label class="fxp"><span class="fxp-name">${n}</span><input type="number" data-v="${n}" /></label>`).join('');
  for (const inp of fields.querySelectorAll('input')) {
    inp.addEventListener('change', () => {
      const t = { ...verticalTransform(r) };
      const c = croppedSize(r);
      const v = Number(inp.value);
      if (!Number.isFinite(v)) return;
      if (inp.dataset.v === 'X') t.x = v;
      if (inp.dataset.v === 'Y') t.y = v;
      if (inp.dataset.v === 'Width' && c && v > 0) t.scaleX = v / c.w;
      if (inp.dataset.v === 'Height' && c && v > 0) t.scaleY = v / c.h;
      r.vertical = { transform: t, visible: r.vertical?.visible !== false };
      changed({ props: false });
    });
  }
  body.appendChild(fields);
  queueMicrotask(() => syncVerticalFields(item));
  return s;
}

function setShowOn(r, k) {
  const onVertical = k !== 'main';
  if (onVertical && !r.vertical) {
    // Following the main layout stays that way unless it had been hidden from vertical.
  } else {
    r.vertical = { transform: r.vertical?.transform || { ...verticalTransform(r) }, visible: onVertical };
  }
  if (k === 'vertical') r.hideOnMain = true;
  else delete r.hideOnMain;
  if (k === 'vertical' && !verticalOn()) showMessage('Shown on the vertical canvas only (it goes to Twitch mobile with Dual Format). Turn on Vertical to see and place it.');
  changed();
}
window.setShowOn = setShowOn;

function syncVerticalFields(item) {
  const box = $('pExtras');
  if (!box || !verticalOn()) return;
  const t = verticalTransform(raw(item));
  const c = croppedSize(raw(item));
  const vals = { X: Math.round(t.x), Y: Math.round(t.y), Width: c ? Math.round(c.w * t.scaleX) : '', Height: c ? Math.round(c.h * t.scaleY) : '' };
  for (const inp of box.querySelectorAll('[data-v]')) if (document.activeElement !== inp) inp.value = vals[inp.dataset.v];
}

function verticalPreset(item, how) {
  if (how === 'follow') {
    item.vertical = null;
    changed();
    return;
  }
  const c = croppedSize(item);
  if (!c) return;
  const { w: vw, h: vh } = vSize();
  const area = { fill: [0, 0, vw, vh], fit: null, top: [0, 0, vw, vh / 2], bottom: [0, vh / 2, vw, vh / 2] }[how];
  let t;
  if (!area) {
    const s = vw / c.w;
    t = { ...item.transform, rotation: 0, x: 0, y: (vh - c.h * s) / 2, scaleX: s, scaleY: s };
  } else {
    // Cover the area, centred (the cropped-off part is outside the canvas or under the other half).
    const [ax, ay, aw, ah] = area;
    const s = Math.max(aw / c.w, ah / c.h);
    t = { ...item.transform, rotation: 0, x: ax + (aw - c.w * s) / 2, y: ay + (ah - c.h * s) / 2, scaleX: s, scaleY: s };
    // Half layouts crop the source to the area so it doesn't spill into the other half.
    if (how !== 'fill') {
      const extraW = (c.w * s - aw) / s;
      const extraH = (c.h * s - ah) / s;
      t.cropLeft = item.transform.cropLeft + extraW / 2;
      t.cropRight = item.transform.cropRight + extraW / 2;
      t.cropTop = item.transform.cropTop + extraH / 2;
      t.cropBottom = item.transform.cropBottom + extraH / 2;
      t.x = ax;
      t.y = ay;
    }
  }
  item.vertical = { transform: t, visible: true };
  changed();
}

// The vertical pane: its preview, plus dragging the selected source around on it.
const vCanvas = $('vCanvas');
const vCtx = vCanvas?.getContext('2d', { alpha: false });
let vPending = null;

window.studio.onPreviewFrame((frame) => {
  if (frame.vertical) vPending = frame;
});

function vDrawLoop() {
  if (vPending && vCanvas && verticalOn()) {
    paint(vCanvas, vCtx, vPending);
    vPending = null;
  }
  requestAnimationFrame(vDrawLoop);
}
requestAnimationFrame(vDrawLoop);

function renderVerticalPane() {
  const pane = $('verticalPane');
  if (!pane) return;
  const on = verticalOn();
  pane.hidden = !on;
  $('verticalToggle')?.classList.toggle('on', on);
  if (!on) return;
  const { w, h } = vSize();
  $('vStage').style.setProperty('--ar', String(w / h));
  $('vSizeLabel').textContent = `${w}×${h}`;
  renderVerticalOverlay();
}

function renderVerticalOverlay() {
  const ov = $('vOverlay');
  if (!ov || !verticalOn()) return;
  ov.innerHTML = '';
  const item = selectedItem();
  if (!item || ['bundle', 'scene'].includes(itemKind(item))) return;
  if (raw(item).vertical?.visible === false) return;
  const c = croppedSize(raw(item));
  if (!c) return;
  const t = verticalTransform(raw(item));
  const { w: vw, h: vh } = vSize();
  const box = document.createElement('div');
  box.className = 'sel-box';
  Object.assign(box.style, {
    left: `${(t.x / vw) * 100}%`,
    top: `${(t.y / vh) * 100}%`,
    width: `${((c.w * t.scaleX) / vw) * 100}%`,
    height: `${((c.h * t.scaleY) / vh) * 100}%`,
    transform: `rotate(${t.rotation || 0}deg)`,
  });
  box.innerHTML = '<div class="handle se" data-h="se"></div>';
  ov.appendChild(box);
}

{
  const ov = $('vOverlay');
  let drag = null;
  ov?.addEventListener('pointerdown', (e) => {
    const item = selectedItem();
    if (!item || !e.target.closest('.sel-box') || state.collection.previewLocked) return;
    const r = raw(item);
    const rect = ov.getBoundingClientRect();
    const { w: vw } = vSize();
    drag = { r, start: { ...verticalTransform(r) }, x: e.clientX, y: e.clientY, k: vw / rect.width, resize: Boolean(e.target.dataset.h), c: croppedSize(r) };
    ov.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  ov?.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = (e.clientX - drag.x) * drag.k;
    const dy = (e.clientY - drag.y) * drag.k;
    const t = { ...drag.start };
    if (drag.resize && drag.c) {
      // Corner: scale evenly, keeping the top-left corner put.
      const w0 = drag.c.w * drag.start.scaleX;
      const s = Math.max(0.02, (w0 + dx) / w0);
      t.scaleX = drag.start.scaleX * s;
      t.scaleY = drag.start.scaleY * s;
    } else {
      t.x = Math.round(drag.start.x + dx);
      t.y = Math.round(drag.start.y + dy);
    }
    drag.r.vertical = { transform: t, visible: true };
    changed({ lists: false });
  });
  const end = () => (drag = null);
  ov?.addEventListener('pointerup', end);
  ov?.addEventListener('pointercancel', end);
}

async function setVertical(patch) {
  state.collection.vertical = { enabled: false, width: 1080, height: 1920, ...(state.collection.vertical || {}), ...patch };
  changed();
  renderVerticalPane();
}

$('verticalToggle')?.addEventListener('click', () => setVertical({ enabled: !verticalOn() }));
$('vClose')?.addEventListener('click', () => setVertical({ enabled: false }));
$('vSize')?.addEventListener('change', (e) => {
  const [w, h] = e.target.value.split('x').map(Number);
  setVertical({ width: w, height: h });
});

// Vertical outputs: go live and record, separately from the main ones.
const vOut = { live: false, rec: false, busy: false };

async function vToggle(kind) {
  if (vOut.busy) return;
  vOut.busy = true;
  try {
    if (kind === 'live') {
      if (vOut.live) await window.studio.stopVerticalStream();
      else await window.studio.startVerticalStream();
      vOut.live = !vOut.live;
    } else {
      if (vOut.rec) {
        const file = await window.studio.stopVerticalRecording();
        if (file) showMessage(`Vertical recording saved: ${baseName(file)}`);
      } else {
        await window.studio.startVerticalRecording();
      }
      vOut.rec = !vOut.rec;
    }
  } catch (e) {
    showMessage(cleanError(e), 'error');
  } finally {
    vOut.busy = false;
    renderVerticalButtons();
  }
}

function renderVerticalButtons() {
  const live = $('vLiveBtn');
  const rec = $('vRecBtn');
  if (!live || !rec) return;
  live.textContent = vOut.live ? 'End vertical stream' : 'Go live';
  live.classList.toggle('danger', vOut.live);
  rec.textContent = vOut.rec ? 'Stop' : 'Record';
  rec.classList.toggle('danger', vOut.rec);
  $('vStage').classList.toggle('recording', vOut.live || vOut.rec);
}

$('vLiveBtn')?.addEventListener('click', () => vToggle('live'));
$('vRecBtn')?.addEventListener('click', () => vToggle('rec'));
$('vSettings')?.addEventListener('click', () => openSettings('vertical'));

/** Engine status tells us if a vertical output ended on its own (network drop, disk full). */
function syncVerticalOutputs(outputs) {
  const ids = new Set((outputs || []).filter((o) => o.state !== 'stopped' && o.state !== 'error').map((o) => o.id));
  const live = ids.has('stream-v');
  const rec = ids.has('record-v');
  if (!vOut.busy && (live !== vOut.live || rec !== vOut.rec)) {
    vOut.live = live;
    vOut.rec = rec;
    renderVerticalButtons();
  }
}

// Settings → Vertical
function renderVerticalSettings() {
  const v = state.settings.vertical || {};
  $('vsService').value = v.service || 'youtube';
  $('vsServer').value = v.server || '';
  $('vsKey').value = '';
  $('vsKey').placeholder = v.hasKey ? 'Saved (encrypted). Type to replace.' : 'Paste the stream key for your vertical stream';
  $('vsBitrate').value = String(v.bitrateKbps || 6000);
  $('vsRecordWithMain').checked = v.recordWithMain !== false;
  $('vsServerField').hidden = (v.service || 'youtube') === 'youtube';
  $('vsHint').textContent = VERTICAL_HINTS[v.service || 'youtube'];
  const { w, h } = vSize();
  $('vsSize').value = `${w}x${h}`;
}

const VERTICAL_HINTS = {
  youtube: 'YouTube shows vertical live streams in the Shorts feed. Use a separate stream key (YouTube Studio → Go live → Stream key) so your main stream keeps going too.',
  tiktok: 'TikTok LIVE gives you a server URL and stream key in LIVE Studio / LIVE Center (needs LIVE access on your account).',
  custom: 'Any RTMP / RTMPS server: Instagram (via a restreaming service), Kick, a second Twitch channel, or a restreamer.',
};

async function vertSettingsPatch(patch) {
  const res = await window.studio.updateSettings({ vertical: patch });
  state.settings = res.settings;
  renderVerticalSettings();
}

$('vsService')?.addEventListener('change', (e) => vertSettingsPatch({ service: e.target.value }));
$('vsServer')?.addEventListener('change', (e) => vertSettingsPatch({ server: e.target.value.trim() }));
$('vsKey')?.addEventListener('change', (e) => e.target.value.trim() && vertSettingsPatch({ key: e.target.value.trim() }));
$('vsRecordWithMain')?.addEventListener('change', (e) => vertSettingsPatch({ recordWithMain: e.target.checked }));
$('vsBitrate')?.addEventListener('change', (e) => vertSettingsPatch({ bitrateKbps: clamp(Number(e.target.value) || 6000, 500, 50000) }));
$('vsSize')?.addEventListener('change', (e) => {
  const [w, h] = e.target.value.split('x').map(Number);
  setVertical({ width: w, height: h });
});
