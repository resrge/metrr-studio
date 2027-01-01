// Metrr Studio Stream Deck plugin.
// Talks to the Stream Deck app (its WebSocket) on one side and to Metrr's remote control
// (Settings → Remote) on the other, and keeps every key's look in step with Metrr.

/* global WebSocket */
const DEFAULTS = { host: '127.0.0.1', port: 4466, password: '' };

let sd = null;
let pluginUUID = '';
let globals = { ...DEFAULTS };
let haveGlobals = false;
const keys = new Map(); // context -> { action, settings }
const inspectors = new Map(); // action context with an open property inspector -> action UUID

let metrr = null;
let metrrState = null;
let link = { connected: false, error: 'Not connected yet' };
let retryTimer = null;
let seq = 0;
const pending = new Map();

const kind = (action) => action.split('.').pop();

function toSD(msg) {
  if (sd && sd.readyState === 1) sd.send(JSON.stringify(msg));
}

// ---------------------------------------------------------------------------------------------
// Stream Deck side
// ---------------------------------------------------------------------------------------------

// Called by the Stream Deck app when it loads plugin.html.
// eslint-disable-next-line no-unused-vars
function connectElgatoStreamDeckSocket(port, uuid, registerEvent) {
  pluginUUID = uuid;
  sd = new WebSocket(`ws://127.0.0.1:${port}`);
  sd.onopen = () => {
    toSD({ event: registerEvent, uuid });
    toSD({ event: 'getGlobalSettings', context: uuid });
  };
  sd.onmessage = (e) => {
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    const ctx = m.context;
    switch (m.event) {
      case 'didReceiveGlobalSettings': {
        const next = { ...DEFAULTS, ...(m.payload?.settings || {}) };
        const changed = !haveGlobals || next.host !== globals.host || next.port !== globals.port || next.password !== globals.password;
        globals = next;
        haveGlobals = true;
        if (changed) connectMetrr();
        break;
      }
      case 'willAppear':
        keys.set(ctx, { action: m.action, settings: m.payload?.settings || {} });
        render(ctx);
        break;
      case 'willDisappear':
        keys.delete(ctx);
        break;
      case 'didReceiveSettings':
        if (keys.has(ctx)) keys.get(ctx).settings = m.payload?.settings || {};
        render(ctx);
        break;
      case 'keyDown':
        press(ctx, m.action, m.payload?.settings || keys.get(ctx)?.settings || {});
        break;
      case 'propertyInspectorDidAppear':
        inspectors.set(ctx, m.action);
        tellInspector(ctx);
        break;
      case 'propertyInspectorDidDisappear':
        inspectors.delete(ctx);
        break;
      case 'sendToPlugin':
        fromInspector(ctx, m.payload || {});
        break;
      default:
    }
  };
}

function fromInspector(ctx, msg) {
  if (msg.type === 'globals') {
    globals = { ...DEFAULTS, ...msg.globals, port: Number(msg.globals?.port) || DEFAULTS.port };
    toSD({ event: 'setGlobalSettings', context: pluginUUID, payload: globals });
    connectMetrr();
  } else if (msg.type === 'hello') {
    tellInspector(ctx);
  }
}

function tellInspector(ctx) {
  const action = inspectors.get(ctx);
  if (!action) return;
  toSD({
    event: 'sendToPropertyInspector',
    action,
    context: ctx,
    payload: { type: 'state', link, globals, state: metrrState },
  });
}
const tellInspectors = () => {
  for (const ctx of inspectors.keys()) tellInspector(ctx);
};

// ---------------------------------------------------------------------------------------------
// Metrr side
// ---------------------------------------------------------------------------------------------

function connectMetrr() {
  clearTimeout(retryTimer);
  if (metrr) {
    metrr.onclose = null;
    try {
      metrr.close();
    } catch {
      /* already closed */
    }
    metrr = null;
  }
  if (!globals.password) {
    setLink(false, 'Enter the password from Metrr → Settings → Remote');
    return;
  }
  let ws;
  try {
    ws = new WebSocket(`ws://${globals.host || '127.0.0.1'}:${Number(globals.port) || 4466}`);
  } catch (err) {
    setLink(false, String(err.message || err));
    return retry();
  }
  metrr = ws;
  let wrongPassword = false;
  ws.onopen = () => ws.send(JSON.stringify({ op: 'hello', password: globals.password, client: 'Stream Deck' }));
  ws.onmessage = (e) => {
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    if (m.op === 'hello') {
      if (!m.ok) {
        wrongPassword = /password/i.test(m.error || '');
        setLink(false, m.error || 'Metrr refused the connection');
        return;
      }
      metrrState = m.state || null;
      setLink(true, '');
      renderAll();
    } else if (m.op === 'state') {
      metrrState = m.state || metrrState;
      renderAll();
      tellInspectors();
    } else if (m.op === 'result' && pending.has(m.re)) {
      pending.get(m.re)(m);
      pending.delete(m.re);
    }
  };
  ws.onclose = () => {
    if (metrr !== ws) return;
    metrr = null;
    if (!wrongPassword) setLink(false, 'Metrr isn’t running, or remote control is off (Settings → Remote)');
    renderAll();
    // A wrong password won't fix itself: wait for a new one from the inspector.
    if (!wrongPassword) retry();
  };
  ws.onerror = () => {};
}

function retry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connectMetrr, 3000);
}

function setLink(connected, error) {
  link = { connected, error };
  tellInspectors();
}

function command(cmd) {
  return new Promise((resolve) => {
    if (!metrr || metrr.readyState !== 1 || !link.connected) return resolve({ ok: false, error: link.error || 'Not connected to Metrr' });
    const id = ++seq;
    pending.set(id, resolve);
    metrr.send(JSON.stringify({ ...cmd, id }));
    // A clip waits its "after" seconds, then writes its files.
    const wait = cmd.op === 'saveClip' || cmd.op === 'replay' ? 10_000 + (Number(cmd.after) || 60) * 1000 + 120_000 : 10_000;
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resolve({ ok: false, error: 'Metrr didn’t answer' });
      }
    }, wait);
  });
}

// ---------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------

const findScene = (key) => metrrState?.scenes?.find((s) => s.id === key) || metrrState?.scenes?.find((s) => s.name === key);
const findStrip = (key) => metrrState?.strips?.find((s) => s.id === key) || metrrState?.strips?.find((s) => s.name === key);
const findPad = (key) => metrrState?.pads?.find((p) => p.id === key) || metrrState?.pads?.find((p) => p.name === key);
function findSource(settings) {
  const scene = settings.scene ? findScene(settings.scene) : findScene(metrrState?.program);
  return scene?.sources?.find((s) => s.id === settings.source) || scene?.sources?.find((s) => s.name === settings.source) || null;
}

/** Make one key match Metrr: its state (lit or not) and, unless you typed one, its title. */
function render(ctx) {
  const key = keys.get(ctx);
  if (!key) return;
  const s = key.settings || {};
  let lit = 0;
  let title = '';
  const st = metrrState;
  switch (kind(key.action)) {
    case 'scene': {
      const sc = findScene(s.scene);
      lit = sc && st && (st.program === sc.id || (st.studioMode && s.preview && st.preview === sc.id)) ? 1 : 0;
      title = sc?.name || '';
      break;
    }
    case 'mute': {
      const strip = findStrip(s.strip);
      lit = strip?.muted ? 1 : 0;
      title = strip?.name || '';
      break;
    }
    case 'source': {
      const src = findSource(s);
      lit = src && !src.visible ? 1 : 0;
      title = src?.name || '';
      break;
    }
    case 'stream':
      lit = st?.streaming ? 1 : 0;
      title = st?.streaming ? 'LIVE' : 'Go Live';
      break;
    case 'record':
      lit = st?.recording ? 1 : 0;
      title = st?.recording ? 'REC' : 'Record';
      break;
    case 'pad':
      title = findPad(s.pad)?.name || '';
      break;
    case 'transition':
      title = 'Transition';
      break;
    case 'screenshot':
    case 'replay':
    case 'saveclip':
      title = '';
      break;
    default:
  }
  if (!link.connected) title = 'Metrr?';
  if (['scene', 'mute', 'source', 'stream', 'record'].includes(kind(key.action))) toSD({ event: 'setState', context: ctx, payload: { state: lit } });
  // An empty title from us leaves the one you set in Stream Deck alone.
  if (title && !s.customTitle) toSD({ event: 'setTitle', context: ctx, payload: { title, target: 0 } });
}

function renderAll() {
  for (const ctx of keys.keys()) render(ctx);
}

async function press(ctx, action, s) {
  let cmd = null;
  switch (kind(action)) {
    case 'scene':
      cmd = { op: 'scene', scene: s.scene, preview: Boolean(s.preview) };
      break;
    case 'mute':
      cmd = { op: 'mute', strip: s.strip };
      break;
    case 'source':
      cmd = { op: 'source', scene: s.scene || undefined, source: s.source };
      break;
    case 'stream':
      cmd = { op: 'stream' };
      break;
    case 'record':
      cmd = { op: 'record' };
      break;
    case 'pad':
      cmd = { op: 'pad', pad: s.pad };
      break;
    case 'transition':
      cmd = { op: 'transition' };
      break;
    case 'screenshot':
      cmd = { op: 'screenshot' };
      break;
    case 'replay':
      cmd = { op: 'replay', source: 'deck' };
      break;
    case 'saveclip': {
      // Unset fields use Metrr's own Save Clip settings.
      cmd = { op: 'saveClip', source: 'deck', label: s.label || '' };
      if (Number(s.seconds) > 0) cmd.seconds = Number(s.seconds);
      if (s.after !== undefined && s.after !== '') cmd.after = Number(s.after) || 0;
      cmd.twitchMarker = s.twitchMarker !== false;
      cmd.twitchClip = Boolean(s.twitchClip);
      break;
    }
    default:
  }
  if (!cmd) return;
  const r = await command(cmd);
  if (!r.ok) {
    toSD({ event: 'showAlert', context: ctx });
    return;
  }
  if (['pad', 'screenshot', 'replay', 'saveclip', 'transition'].includes(kind(action))) toSD({ event: 'showOk', context: ctx });
}
