'use strict';
/* global state, els, $, escapeHtml, changed, renderOverlay, renderLists, renderProps, showMessage, cleanError, baseName, saveSoon */
// Metrr 0.16 tools: undo/redo, lock preview, the stats panel, and the recordings tools
// (show recordings, MKV → MP4 remux). Loaded after renderer.js, extras.js and info.js.

// ---------------------------------------------------------------------------
// Undo / redo
// ---------------------------------------------------------------------------
// Snapshots cover what people build: scenes, bundles, the transition and the vertical layout.
// Audio levels, which scene is showing and what's live are left alone, so undo never cuts
// the stream to another scene or jumps a fader.

const HISTORY_LIMIT = 100;
const undoHistory = { undo: [], redo: [], last: null, timer: null, restoring: false };

function historySnapshot() {
  const c = state.collection;
  if (!c) return null;
  return JSON.stringify({ scenes: c.scenes, bundles: c.bundles || [], transition: c.transition || null, vertical: c.vertical || null });
}

function historyReset() {
  undoHistory.undo = [];
  undoHistory.redo = [];
  undoHistory.last = historySnapshot();
  syncHistoryButtons();
  syncLock();
}

/** Called from changed(): commits once edits settle, so one drag is one undo step. */
function historyNote() {
  if (undoHistory.restoring || undoHistory.last === null) return;
  clearTimeout(undoHistory.timer);
  undoHistory.timer = setTimeout(historyCommit, 450);
  syncHistoryButtons();
}

function historyCommit() {
  clearTimeout(undoHistory.timer);
  undoHistory.timer = null;
  const now = historySnapshot();
  if (now === null || now === undoHistory.last) return;
  undoHistory.undo.push(undoHistory.last);
  if (undoHistory.undo.length > HISTORY_LIMIT) undoHistory.undo.shift();
  undoHistory.redo = [];
  undoHistory.last = now;
  syncHistoryButtons();
}

function historyStep(from, to, label) {
  if (state.drag) return; // never mid-drag
  historyCommit(); // fold in an edit still waiting for its pause
  if (!from.length) return;
  const snap = from.pop();
  to.push(undoHistory.last);
  const data = JSON.parse(snap);
  const c = state.collection;
  const keepCurrent = c.currentSceneId;
  const keepProgram = c.programSceneId;
  c.scenes = data.scenes;
  c.bundles = data.bundles;
  if (data.transition) c.transition = data.transition;
  if (data.vertical) c.vertical = data.vertical;
  else delete c.vertical;
  const exists = (id) => c.scenes.some((s) => s.id === id);
  c.currentSceneId = exists(keepCurrent) ? keepCurrent : c.scenes[0].id;
  if (keepProgram !== undefined) c.programSceneId = exists(keepProgram) ? keepProgram : c.currentSceneId;
  const items = [...c.scenes.flatMap((s) => s.items), ...c.bundles.flatMap((b) => b.items)];
  if (state.selectedId && !items.some((i) => i.id === state.selectedId)) state.selectedId = null;
  undoHistory.last = snap;
  undoHistory.restoring = true;
  try {
    changed();
  } finally {
    undoHistory.restoring = false;
  }
  syncHistoryButtons();
  showMessage(label);
}

const undo = () => historyStep(undoHistory.undo, undoHistory.redo, 'Undone');
const redo = () => historyStep(undoHistory.redo, undoHistory.undo, 'Redone');

function syncHistoryButtons() {
  const u = $('undoBtn');
  const r = $('redoBtn');
  if (u) u.disabled = !undoHistory.undo.length && !undoHistory.timer;
  if (r) r.disabled = !undoHistory.redo.length;
}

$('undoBtn')?.addEventListener('click', undo);
$('redoBtn')?.addEventListener('click', redo);
window.addEventListener(
  'keydown',
  (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k !== 'z' && k !== 'y') return;
    // Text boxes keep their own undo; dialogs aren't part of the scene.
    if (e.target.closest?.('input, select, textarea, [contenteditable="true"]')) return;
    if (document.querySelector('.modal-backdrop:not([hidden])')) return;
    if (!state.collection) return;
    e.preventDefault();
    e.stopPropagation();
    if (k === 'y' || e.shiftKey) redo();
    else undo();
  },
  true,
);

// ---------------------------------------------------------------------------
// Lock preview
// ---------------------------------------------------------------------------

function syncLock() {
  const on = Boolean(state.collection?.previewLocked);
  const btn = $('lockPreview');
  if (btn) {
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on
      ? 'Preview locked: sources can be picked but not moved or resized. Click to unlock.'
      : 'Lock the preview so nothing on the canvas can be dragged or resized by accident';
  }
  els.stage?.classList.toggle('preview-locked', on);
}

$('lockPreview')?.addEventListener('click', () => {
  if (!state.collection) return;
  state.collection.previewLocked = !state.collection.previewLocked;
  syncLock();
  renderOverlay();
  saveSoon();
  showMessage(state.collection.previewLocked ? 'Preview locked' : 'Preview unlocked');
});

// ---------------------------------------------------------------------------
// Stats panel
// ---------------------------------------------------------------------------

const stats = { open: false, timer: null, metrics: null, status: null, encoders: [] };
window.studio.onEncoderLoad?.((list) => {
  stats.encoders = list;
  if (stats.open) renderStats();
});
const OUTPUT_NAMES = { stream: 'Stream', record: 'Recording', 'stream-v': 'Vertical stream', 'record-v': 'Vertical recording', replay: 'Replay buffer', virtualcam: 'Virtual camera' };

/** "stream-abc123" → the destination's name from Settings → Multistream. */
const destinationName = (id) => {
  const d = (state.settings?.destinations || []).find((x) => `stream-${x.id}` === id);
  return d ? `Stream: ${d.name}` : '';
};

const fmtDuration = (sec) => {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`;
};

function statCell(label, value, warn = false) {
  return `<div class="stat-cell${warn ? ' warn' : ''}"><span>${label}</span><b>${value}</b></div>`;
}

/** Called by pollStatus with each engine status, and by the panel's own timer. */
function renderStats(s) {
  if (s) stats.status = s;
  if (!stats.open) return;
  s = stats.status;
  const m = stats.metrics;
  const grid = $('statsGrid');
  const outs = $('statsOutputs');
  if (!grid || !outs) return;
  const cells = [];
  if (s) {
    const target = s.fps || 0;
    cells.push(statCell('Render', `${(s.renderFps || 0).toFixed(1)}${target ? ` / ${target}` : ''} fps`, target && s.renderFps < target * 0.9));
    cells.push(statCell('Frame time', `${(s.frameMs || 0).toFixed(1)} ms`, target && s.frameMs > 1000 / target));
    cells.push(statCell('Lagged frames', String(s.laggedFrames || 0), s.laggedFrames > 0));
    if (s.canvasWidth) cells.push(statCell('Canvas', `${s.canvasWidth}×${s.canvasHeight}`));
  }
  if (m) {
    cells.push(statCell('CPU (Metrr)', `${(m.cpu / Math.max(1, m.cores)).toFixed(1)}%`, m.cpu / Math.max(1, m.cores) > 80));
    cells.push(statCell('Memory', `${Math.round(m.memoryMB)} MB`));
    if (m.diskFreeGB !== null && m.diskFreeGB !== undefined) cells.push(statCell('Free disk', `${m.diskFreeGB.toFixed(1)} GB`, m.diskFreeGB < 10));
  }
  if (s?.adapter) cells.push(`<div class="stat-cell wide"><span>GPU</span><b>${escapeHtml(s.adapter)}${s.backend ? ` · ${escapeHtml(s.backend)}` : ''}</b></div>`);
  // Each GPU's video encoder (0.24): Windows' own reading, every program's encodes included.
  for (const d of stats.encoders || []) {
    const using = d.outputs.map((id) => OUTPUT_NAMES[id] || destinationName(id) || id);
    const value = `${d.percent}%${using.length ? ` · ${using.length > 3 ? `${using.slice(0, 3).join(', ')} +${using.length - 3}` : using.join(', ')}` : ''}`;
    cells.push(`<div class="stat-cell wide${d.percent >= 90 ? ' warn' : ''}"><span>Video encode · ${escapeHtml(d.name)}</span><b>${escapeHtml(value)}</b></div>`);
  }
  grid.innerHTML = cells.join('') || '<div class="stat-empty">Waiting for the engine…</div>';

  const list = (s?.outputs || []).filter((o) => o.state && o.state !== 'stopped');
  outs.innerHTML = list.length
    ? list
        .map((o) => {
          const total = (o.frames || 0) + (o.dropped || 0);
          const pct = total ? ((o.dropped || 0) / total) * 100 : 0;
          return `<div class="stat-out">
            <div class="stat-out-head"><b>${escapeHtml(OUTPUT_NAMES[o.id] || destinationName(o.id) || o.id)}</b><span class="stat-state ${escapeHtml(o.state)}">${escapeHtml(o.state)}</span></div>
            <div class="stat-out-row">
              <span>${fmtDuration(o.seconds)}</span>
              <span>${o.id.startsWith('replay') ? `${(o.kbps || 0).toFixed(1)} MB buffered` : `${Math.round(o.kbps || 0).toLocaleString()} kb/s`}</span>
              <span class="${o.dropped ? 'warn' : ''}">${(o.dropped || 0).toLocaleString()} dropped (${pct.toFixed(1)}%)</span>
              ${o.reconnects ? `<span class="warn">${o.reconnects} reconnect${o.reconnects === 1 ? '' : 's'}</span>` : ''}
              ${o.encoder ? `<span>${escapeHtml(o.encoder)}</span>` : ''}
            </div>
            ${o.error ? `<div class="stat-err">${escapeHtml(o.error)}</div>` : ''}
          </div>`;
        })
        .join('')
    : '<div class="stat-empty">Not streaming or recording.</div>';
}

async function refreshMetrics() {
  try {
    stats.metrics = await window.studio.appMetrics();
  } catch {
    stats.metrics = null;
  }
  renderStats();
}

function toggleStats(open = !stats.open) {
  stats.open = open;
  $('statsPanel').hidden = !open;
  els.statRender.classList.toggle('on', open);
  clearInterval(stats.timer);
  if (open) {
    refreshMetrics();
    stats.timer = setInterval(refreshMetrics, 1000);
  }
  renderStats();
}

els.statRender?.addEventListener('click', () => toggleStats());
$('statsClose')?.addEventListener('click', () => toggleStats(false));
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && stats.open && !document.querySelector('.modal-backdrop:not([hidden])')) toggleStats(false);
});

// ---------------------------------------------------------------------------
// Recordings: show the folder, remux MKV → MP4
// ---------------------------------------------------------------------------

$('sShowRecordings')?.addEventListener('click', async () => {
  try {
    await window.studio.openRecordings();
  } catch (err) {
    showMessage(`Couldn't open the recordings folder: ${cleanError(err)}`, 'error');
  }
});

{
  const btn = $('sRemux');
  const status = $('sRemuxStatus');
  btn?.addEventListener('click', async () => {
    const files = await window.studio.pickFiles('recording', true);
    if (!files?.length) return;
    btn.disabled = true;
    status.className = 'field-hint';
    status.textContent = `Remuxing ${baseName(files[0])}…`;
    const off = window.studio.onRemuxProgress(({ index, total, file }) => {
      status.textContent = `Remuxing ${index + 1} of ${total}: ${baseName(file)}…`;
    });
    try {
      const results = await window.studio.remuxRecordings(files);
      const ok = results.filter((r) => r.ok);
      const bad = results.filter((r) => !r.ok);
      const parts = [];
      if (ok.length === 1) parts.push(`Made ${baseName(ok[0].output)}.`);
      else if (ok.length) parts.push(`Made ${ok.length} MP4 files.`);
      if (bad.length) parts.push(`${bad.length === 1 ? baseName(bad[0].input) : `${bad.length} files`} couldn't be remuxed: ${bad[0].error}`);
      status.textContent = parts.join(' ');
      status.className = `field-hint${bad.length ? ' error' : ' ok'}`;
      showMessage(parts.join(' '), bad.length ? 'error' : '');
    } catch (err) {
      status.textContent = `Remux failed: ${cleanError(err)}`;
      status.className = 'field-hint error';
    } finally {
      off?.();
      btn.disabled = false;
    }
  });
}

// renderer.js's init can finish before this file loads; arm undo here in that case.
if (state.collection && undoHistory.last === null) historyReset();
