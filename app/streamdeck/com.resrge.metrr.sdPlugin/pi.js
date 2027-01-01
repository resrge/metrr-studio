// Property inspector: pick what a key controls, and the connection to Metrr.
/* global WebSocket */
let sd = null;
let ctx = '';
let action = '';
let settings = {};
let latest = { link: { connected: false }, state: null, globals: {} };

const $ = (id) => document.getElementById(id);
const kind = () => action.split('.').pop();
const send = (msg) => sd && sd.readyState === 1 && sd.send(JSON.stringify(msg));

// eslint-disable-next-line no-unused-vars
function connectElgatoStreamDeckSocket(port, uuid, registerEvent, info, actionInfo) {
  ctx = uuid;
  const a = JSON.parse(actionInfo || '{}');
  action = a.action || '';
  settings = a.payload?.settings || {};
  sd = new WebSocket(`ws://127.0.0.1:${port}`);
  sd.onopen = () => {
    send({ event: registerEvent, uuid });
    send({ event: 'getGlobalSettings', context: uuid });
    send({ event: 'sendToPlugin', action, context: uuid, payload: { type: 'hello' } });
  };
  sd.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.event === 'sendToPropertyInspector' && m.payload?.type === 'state') {
      latest = m.payload;
      render();
    } else if (m.event === 'didReceiveGlobalSettings') {
      fillConnection(m.payload?.settings || {});
    } else if (m.event === 'didReceiveSettings') {
      settings = m.payload?.settings || {};
      render();
    }
  };
}

function fillConnection(g) {
  if (document.activeElement !== $('password')) $('password').value = g.password || '';
  if (document.activeElement !== $('port')) $('port').value = g.port || 4466;
  if (document.activeElement !== $('host')) $('host').value = g.host && g.host !== '127.0.0.1' ? g.host : '';
  if (!g.password) $('conn').open = true;
}

$('save').addEventListener('click', () => {
  const globals = { password: $('password').value.trim(), port: Number($('port').value) || 4466, host: $('host').value.trim() || '127.0.0.1' };
  send({ event: 'setGlobalSettings', context: ctx, payload: globals });
  send({ event: 'sendToPlugin', action, context: ctx, payload: { type: 'globals', globals } });
  $('status').textContent = 'Connecting…';
});

function save(patch) {
  settings = { ...settings, ...patch };
  send({ event: 'setSettings', context: ctx, payload: settings });
}

function select(label, key, options, empty) {
  const row = document.createElement('div');
  row.className = 'row';
  const l = document.createElement('label');
  l.textContent = label;
  const sel = document.createElement('select');
  const opts = [...options];
  // Keep a choice that's gone (renamed / deleted) visible rather than silently changing it.
  if (settings[key] && !opts.some((o) => o.value === settings[key])) opts.unshift({ value: settings[key], label: `${settings[key]} (not found)` });
  sel.innerHTML = '';
  const first = document.createElement('option');
  first.value = '';
  first.textContent = empty;
  sel.appendChild(first);
  for (const o of opts) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    sel.appendChild(opt);
  }
  sel.value = settings[key] || '';
  sel.addEventListener('change', () => save({ [key]: sel.value }));
  row.append(l, sel);
  return row;
}

function check(label, key, hint) {
  const row = document.createElement('div');
  row.className = 'row';
  const l = document.createElement('label');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = Boolean(settings[key]);
  box.addEventListener('change', () => save({ [key]: box.checked }));
  const span = document.createElement('span');
  span.textContent = ` ${hint}`;
  row.append(l, box, span);
  row.firstChild.textContent = label;
  return row;
}

function text(label, key, placeholder) {
  const row = document.createElement('div');
  row.className = 'row';
  const l = document.createElement('label');
  l.textContent = label;
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = placeholder;
  input.value = settings[key] || '';
  input.addEventListener('change', () => save({ [key]: input.value.trim().slice(0, 120) }));
  row.append(l, input);
  return row;
}

function render() {
  const { link, state } = latest;
  const status = $('status');
  status.className = `status${link.connected ? ' ok' : ''}`;
  status.textContent = link.connected ? 'Connected to Metrr Studio' : link.error || 'Not connected';
  fillConnection(latest.globals || {});
  const f = $('fields');
  f.innerHTML = '';
  if (!state) return;
  const scenes = state.scenes.map((s) => ({ value: s.id, label: s.name }));
  switch (kind()) {
    case 'scene':
      f.append(select('Scene', 'scene', scenes, 'Choose a scene…'));
      if (state.studioMode) f.append(check('Studio Mode', 'preview', 'put it in Preview instead'));
      break;
    case 'mute':
      f.append(select('Mixer strip', 'strip', state.strips.map((a) => ({ value: a.id, label: a.name })), 'Choose a strip…'));
      break;
    case 'source': {
      f.append(select('Scene', 'scene', scenes, 'The live scene'));
      const sc = state.scenes.find((s) => s.id === settings.scene) || state.scenes.find((s) => s.id === state.program);
      const srcs = (sc?.sources || []).map((s) => ({ value: s.id, label: s.bundle ? `${s.name} (in ${s.bundle})` : s.name }));
      f.append(select('Source', 'source', srcs, 'Choose a source…'));
      break;
    }
    case 'pad':
      f.append(select('Sound pad', 'pad', state.pads.map((p) => ({ value: p.id, label: p.name })), state.pads.length ? 'Choose a pad…' : 'No pads yet (Mixer → Soundboard)'));
      break;
    case 'stream':
      f.innerHTML = '<div class="hint">Starts the stream, or ends it if you’re live. The key turns red while live.</div>';
      break;
    case 'record':
      f.innerHTML = '<div class="hint">Starts or stops recording. The key turns red while recording.</div>';
      break;
    case 'transition':
      f.innerHTML = '<div class="hint">In Studio Mode, sends the Preview scene live with your transition.</div>';
      break;
    case 'screenshot':
      f.innerHTML = '<div class="hint">Saves a screenshot of what’s live to your recordings folder.</div>';
      break;
    case 'replay':
      f.innerHTML = '<div class="hint">Saves a clip with Metrr’s Save Clip settings (Settings → Output). Use the Save Clip key to set them per key.</div>';
      break;
    case 'saveclip': {
      if (settings.twitchMarker === undefined) save({ twitchMarker: true });
      const secs = [15, 30, 60, 120, 300].map((v) => ({ value: String(v), label: v < 60 ? `${v} seconds` : v === 60 ? '1 minute' : `${v / 60} minutes` }));
      f.append(select('Last', 'seconds', secs, 'As set in Metrr'));
      f.append(select('After', 'after', [0, 5, 10, 15, 30].map((v) => ({ value: String(v), label: v ? `${v} seconds` : 'Nothing' })), 'As set in Metrr'));
      f.append(text('Label', 'label', 'Optional, e.g. "clutch"'));
      f.append(check('Twitch', 'twitchMarker', 'add a stream marker'));
      f.append(check('', 'twitchClip', 'make a Twitch clip'));
      if (state.replayBuffer && !state.replayBuffer.on) {
        const w = document.createElement('div');
        w.className = 'hint';
        w.textContent = 'The replay buffer is off: turn it on in Metrr (the Replay button).';
        f.append(w);
      }
      break;
    }
    default:
  }
}
