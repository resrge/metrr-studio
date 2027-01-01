// Main process: owns the native engine, settings, the scene collection file, and IPC.
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, crashReporter, nativeImage, globalShortcut, screen, net, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const strataLink = require('./strata-link');

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

let engine = null;
let engineLoadError = null;
let enginePath = null;
try {
  // Installed builds keep the engine (and its FFmpeg DLLs) outside the asar archive.
  enginePath = path.join(__dirname, '..', 'engine', 'engine.node').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  // Background removal (0.23): ONNX Runtime and the model sit next to the engine; it loads them on
  // first use (set here so a development build can point elsewhere with the same variables).
  {
    const dir = path.dirname(enginePath);
    const ort = path.join(dir, process.platform === 'win32' ? 'onnxruntime.dll' : process.platform === 'darwin' ? 'libonnxruntime.dylib' : 'libonnxruntime.so');
    process.env.METRR_ORT_PATH ||= ort;
    process.env.METRR_SEG_MODEL ||= path.join(dir, 'models', 'selfie_segmentation.onnx');
  }
  // VST3 plugins (0.23) run in a helper: this same program run as Node, with the script beside the engine.
  process.env.METRR_VST_HELPER ||= process.execPath;
  process.env.METRR_VST_SCRIPT ||= path.join(path.dirname(enginePath), 'vst-helper.js');
  engine = require(enginePath);
} catch (err) {
  engineLoadError = err.message;
}

let gpu = null; // { adapter, backend } once running
let engineStartError = null;

function requireEngine() {
  if (!engine) throw new Error('The engine is not built yet. Run "npm run build:engine".');
  return engine;
}

function sendPreview(frame) {
  if (win && !win.isDestroyed()) win.webContents.send('preview:frame', frame);
  // Projectors: program, the Studio Mode edit scene, or the vertical canvas.
  if (projectors.size) {
    const kind = frame.multiview ? 'grid' : frame.vertical ? 'vertical' : frame.studio ? 'studio' : 'program';
    for (const [w, k] of projectors) {
      if (w.isDestroyed()) continue;
      // The Multiview projector gets Program, Preview and the scene grid.
      if (k === kind || (k === 'multiview' && kind !== 'vertical')) w.webContents.send('projector:frame', frame);
    }
  }
}
const projectors = new Map(); // BrowserWindow -> 'program' | 'studio' | 'vertical' | 'multiview'
let multiviewState = null; // names and live scenes for Multiview projectors (from the main window)
function multiviewProjectorCount() {
  let n = 0;
  for (const [w, k] of projectors) if (k === 'multiview' && !w.isDestroyed()) n += 1;
  return n;
}
function tellMultiviewProjectors() {
  if (win && !win.isDestroyed()) win.webContents.send('multiview:projectors', multiviewProjectorCount());
}

async function startEngine() {
  if (!engine) return;
  try {
    gpu = await engine.startEngine(
      {
        canvasWidth: settings.canvasWidth,
        canvasHeight: settings.canvasHeight,
        fps: settings.fps,
        previewWidth: settings.previewWidth,
      },
      sendPreview,
    );
    engineStartError = null;
  } catch (err) {
    gpu = null;
    engineStartError = err.message;
  }
}

// ---------------------------------------------------------------------------
// Settings + scene collection (both JSON files in the app's data folder)
// ---------------------------------------------------------------------------

const dataFile = (name) => path.join(app.getPath('userData'), name);

// The app was called "Untitled Studio" before it got its name. Carry its settings and scenes over
// the first time Metrr Studio starts (the old folder is left alone as a backup).
function migrateFromOldName() {
  const oldDir = path.join(app.getPath('appData'), 'Untitled Studio');
  for (const file of ['settings.json', 'scenes.json']) {
    const from = path.join(oldDir, file);
    const to = dataFile(file);
    try {
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    } catch (err) {
      console.error(`Could not migrate ${file}:`, err);
    }
  }
}

const defaultSettings = () => ({
  canvasWidth: 1920,
  canvasHeight: 1080,
  fps: 60,
  previewWidth: 960,
  outputDir: app.getPath('videos'),
  bitrateKbps: 12000, // recording
  recordFormat: 'mp4',
  recordTracks: [0],
  encoder: 'auto',
  // 0.21.1: recordings (and the replay buffer) on their own encoder, e.g. the stream on the NVIDIA
  // card and the recording on the CPU's AMD graphics, so they don't fight over one encoder chip.
  // '' = same as the stream. isoEncoder: sources on their own; '' = same as the recording.
  recordEncoder: '',
  isoEncoder: '',
  streamBitrateKbps: 6000,
  streamTrack: 0,
  // Twitch VOD track: a second audio mix saved as the VOD and clips (-1 = off). Track 2 is the
  // usual "everything except music" mix.
  vodTrack: -1,
  audioBitrateKbps: 160,
  // Editable recording: strips on their own audio tracks, chosen sources as their own files,
  // and a timeline of the scenes, all in one folder (see editable-recording.js).
  editableRecording: false,
  // Editable recording: sources on their own are only recorded while they're on the program.
  editableOnlyLive: true,
  // enhanced: Twitch Enhanced Broadcasting (several qualities sent from here); dualFormat: also the
  // vertical canvas, for Twitch mobile; maxTracks / maxKbps: 0 = Twitch decides.
  stream: { service: 'twitch', server: '', keyEnc: '', enhanced: false, dualFormat: false, maxTracks: 0, maxKbps: 0 },
  // The stream's size: 'auto' (1080p at most for Twitch and Kick), 'canvas', '1080' or '720'.
  streamResolution: 'auto',
  // Remote control (Stream Deck plugin, Touch Portal, Companion, scripts).
  remote: { enabled: false, port: 4466, lan: false, password: '' },
  // Streamer extras switched off to save GPU time (family -> false); everything else is on.
  features: {},
  // The vertical canvas's own stream (Shorts / TikTok). Its size lives with the scenes.
  vertical: { service: 'youtube', server: '', keyEnc: '', bitrateKbps: 6000, recordWithMain: true },
  // Stream info (title, category, viewers): which platform and the sign-in (encrypted).
  streamInfo: { platform: '', twitchClientId: '', kickClientId: '', kickClientSecretEnc: '', tokenEnc: '' },
  // 0.18: recordings in H.264 / HEVC / AV1, split every N minutes (0 = one file)
  recordCodec: 'h264',
  segmentMinutes: 0,
  // 0.18: the replay buffer (Save replay keeps the last N seconds)
  // 0.23: Save Clip. The buffer lives on disk; quality 'stream' (the stream's bitrate) or 'high'
  // (the recording's); separate sources go in it with Editable recording on (only while recording
  // if isosOnlyWhileRecording). clip*: what the Save Clip button and hotkey save.
  replay: { seconds: 120, autoStart: false, openInCutline: false, cutlinePath: '', hotkey: '', quality: 'high', isosOnlyWhileRecording: false, clipSeconds: 30, clipAfter: 0, twitchMarker: true, twitchClip: false },
  // 0.23: where clips go ('' = Videos/Metrr Studio/Clips, Movies on Mac). Metrr Cut finds it in suite.json.
  clipsFolder: '',
  vstFolders: [], // extra places to look for VST3 plugins (besides the standard folders)
  // 0.23: live captions from one mixer strip ('' = the first microphone), into the stream's video
  // (toStream) and a .srt next to recordings (srt); hidden: words shown as ***, comma separated.
  captions: { enabled: false, strip: '', toStream: true, srt: true, hidden: '' },
  // 0.18: more places to stream to at the same time as the main stream
  // [{ id, name, service: 'twitch'|'youtube'|'kick'|'custom', server, keyEnc, bitrateKbps, vertical, enabled }]
  destinations: [],
  // 0.19: profiles: named sets of stream + output settings (see PROFILE_KEYS)
  profiles: [{ id: 'default', name: 'Default', values: null }],
  activeProfile: 'default',
  setupDone: false,
});

// Ingest servers for the services that have a fixed one. Kick gives each streamer their own
// server URL (on the Kick dashboard), so it's entered like a custom server.
const { streamTarget, needsKey } = require('./stream-url');
const SERVICE_SERVERS = {
  twitch: 'rtmp://live.twitch.tv/app',
  youtube: 'rtmp://a.rtmp.youtube.com/live2',
};

/** Secrets (stream keys, sign-ins) are encrypted with the OS (DPAPI on Windows) before they're written to disk. */
function seal(secret) {
  if (!secret) return '';
  if (safeStorage.isEncryptionAvailable()) return `enc:${safeStorage.encryptString(secret).toString('base64')}`;
  return `raw:${Buffer.from(secret).toString('base64')}`;
}

function unseal(v) {
  v = v || '';
  try {
    if (v.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'));
    if (v.startsWith('raw:')) return Buffer.from(v.slice(4), 'base64').toString();
  } catch {
    // Encrypted on another PC / user account: ask for it again.
  }
  return '';
}

function saveStreamKey(key) {
  settings.stream.keyEnc = seal(key);
}

function loadStreamKey() {
  return unseal(settings.stream.keyEnc);
}

function streamServer() {
  return SERVICE_SERVERS[settings.stream.service] || settings.stream.server.trim();
}

// --- Stream info (title, category, viewers) for Twitch and Kick ---------------------------------
const { StreamInfo } = require('./stream-info');
const streamInfo = new StreamInfo({
  getConfig: () => ({ ...settings.streamInfo, kickClientSecret: unseal(settings.streamInfo.kickClientSecretEnc) }),
  loadToken: () => {
    try {
      return JSON.parse(unseal(settings.streamInfo.tokenEnc) || 'null');
    } catch {
      return null;
    }
  },
  saveToken: (tok) => {
    settings.streamInfo.tokenEnc = tok ? seal(JSON.stringify(tok)) : '';
    writeJson('settings.json', settings);
  },
  openUrl: (url) => shell.openExternal(url),
});

function streamInfoPublic() {
  const si = settings.streamInfo;
  return { twitchClientId: si.twitchClientId || '', kickClientId: si.kickClientId || '', hasKickSecret: Boolean(unseal(si.kickClientSecretEnc)), ...streamInfo.status() };
}

const infoDone = (err) => {
  if (win && !win.isDestroyed()) win.webContents.send('info:changed', { error: err ? String(err.message || err) : null, status: streamInfoPublic() });
  community.kickSlug = '';
  community.start();
};
ipcMain.handle('info:status', () => streamInfoPublic());
ipcMain.handle('info:signin', (_e, platform) => (platform === 'kick' ? streamInfo.signInKick(infoDone) : streamInfo.signInTwitch(infoDone)));
ipcMain.handle('info:cancel', () => streamInfo.cancel());
ipcMain.handle('info:signout', () => {
  streamInfo.signOut();
  community.kickSlug = '';
  community.start();
  return streamInfoPublic();
});
ipcMain.handle('info:get', () => streamInfo.get());
ipcMain.handle('info:update', (_e, patch) => streamInfo.update(patch || {}));
ipcMain.handle('info:search', (_e, q) => streamInfo.searchCategories(q));

// --- Community (0.17): chat, emotes, alerts, events, goals, subathon -----------------------------
const { Community } = require('./community');
const chatWindows = new Set(); // pop-out chat windows (0.20)
const community = new Community({
  dir: () => app.getPath('userData'),
  clientId: () => streamInfo.apps().twitchClientId,
  twitchToken: () => {
    const tok = streamInfo.loadToken();
    return tok && tok.platform === 'twitch' ? tok : null;
  },
  freshToken: (force) => streamInfo.token(force),
  kickToken: () => {
    const tok = streamInfo.loadToken();
    return tok && tok.platform === 'kick' ? tok : null;
  },
  // Kick alerts (0.24): through Metrr's server, with the streamer's Kick sign-in.
  kickHelper: () => streamInfo.apps().kickHelper,
  kickWith: (fn) => streamInfo.call((tok) => {
    if (tok.platform !== 'kick') throw new Error('Sign in with Kick first (Settings → Channel).');
    return fn(tok);
  }),
  kickApi: (tok, method, p, body) => streamInfo.kickApi(tok, method, p, body),
  kickCall: (method, p, body) => streamInfo.call((tok) => {
    if (tok.platform !== 'kick') throw new Error('Sign in with Kick first (Settings → Channel).');
    return streamInfo.kickApi(tok, method, p, body);
  }),
  // kick.com's own API sits behind a bot check that Chromium's network stack gets through.
  kickFetch: (url, o) => net.fetch(url, o),
  emit: (ch, data) => {
    if (win && !win.isDestroyed()) win.webContents.send(ch, data);
    for (const w of chatWindows) if (!w.isDestroyed()) w.webContents.send(ch, data);
    browserSources.pushFeed(ch, data);
  },
  playSound: (file, volume) => {
    if (engine && gpu && file) engine.playSound(String(file), Number(volume) || 1).catch(() => {});
  },
});
if (process.env.METRR_E2E) global.__metrrCommunity = { community, C: require('./shared/chat-core'), SCOPES: require('./community').SCOPES, fromEventSub: require('./community').fromEventSub }; // end-to-end tests drive it
ipcMain.handle('community:snapshot', () => community.snapshot());
ipcMain.handle('community:config', (_e, cfg) => (cfg ? community.setConfig(cfg) : (community.load(), community.config)));
const plat = (p) => (p === 'kick' ? 'kick' : p === 'twitch' ? 'twitch' : undefined);
ipcMain.handle('community:send', (_e, text, replyTo, platform) => community.send(text, replyTo, plat(platform)));
ipcMain.handle('community:delete', (_e, id, platform) => community.deleteMessage(String(id), plat(platform)));
ipcMain.handle('community:ban', (_e, userId, seconds, reason, platform) => community.ban(userId, Number(seconds) || 0, reason, plat(platform)));
ipcMain.handle('community:test', (_e, type) => community.test(String(type)));
ipcMain.handle('community:replay', (_e, id) => community.replay(String(id)));
ipcMain.handle('community:skip', () => community.skipAlert());
ipcMain.handle('community:subathon', (_e, action, seconds) => community.subathonAction(String(action), Number(seconds) || 0));
ipcMain.handle('community:clear-events', () => {
  community.events = [];
  community.write('events.json', []);
  return [];
});

const publicSettings = () => {
  const { stream, vertical, streamInfo, destinations, profiles, ...rest } = settings;
  return {
    ...rest,
    profiles: profiles.map((p) => ({ id: p.id, name: p.name })),
    destinations: destinations.map(({ keyEnc, ...d }) => ({ ...d, hasKey: Boolean(unseal(keyEnc)) })),
    stream: { service: stream.service, server: stream.server, hasKey: Boolean(loadStreamKey()), enhanced: Boolean(stream.enhanced), dualFormat: Boolean(stream.dualFormat), maxTracks: stream.maxTracks || 0, maxKbps: stream.maxKbps || 0 },
    vertical: { service: vertical.service, server: vertical.server, bitrateKbps: vertical.bitrateKbps, recordWithMain: vertical.recordWithMain !== false, hasKey: Boolean(unseal(vertical.keyEnc)) },
    streamInfo: streamInfoPublic(),
    serviceServers: SERVICE_SERVERS,
  };
};

let settings = null;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(dataFile(file), 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    // Write to a temp file first so a crash mid-write can't leave a half-written file.
    const tmp = dataFile(`${file}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, dataFile(file));
  } catch (err) {
    console.error(`Could not save ${file}:`, err);
  }
}

function timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1240,
    minHeight: 760,
    backgroundColor: '#0d0f13',
    title: 'Metrr Studio',
    icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  // A frozen window is logged, so a freeze can be told apart from a crash afterwards.
  win.on('unresponsive', () => logCrash('window stopped responding', 'the main or render thread is stuck'));
  win.on('responsive', () => logCrash('window responding again', ''));
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Minimized or hidden: no preview to show, so the engine skips making it (GPU readback and
  // copying ~2 MB a frame). Streams and recordings are unaffected.
  const previewOn = (on) => {
    try {
      if (gpu) engine?.setPreviewActive(on);
    } catch {
      /* older engine */
    }
  };
  win.on('minimize', () => previewOn(false));
  win.on('hide', () => previewOn(false));
  win.on('restore', () => previewOn(true));
  win.on('show', () => previewOn(true));
  // The X runs the same orderly exit; the window stays up to show it.
  win.on('close', (event) => {
    event.preventDefault();
    requestExit();
  });
  win.on('closed', () => {
    win = null;
  });
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Crash safety
// ---------------------------------------------------------------------------
// A marker file exists while Metrr runs and is removed on a clean exit. If it's still there at
// startup, the last session ended in a crash: the UI then starts App Audio paused (the newest,
// riskiest capture path) so a bad source can't crash Metrr again on every launch.
// Engine panics go to logs/engine.log; native crash dumps stay on this PC (never uploaded).

const logDir = path.join(app.getPath('userData'), 'logs');
process.env.METRR_LOG_DIR = logDir;
crashReporter.start({ uploadToServer: false });

// --- One Metrr at a time -----------------------------------------------------------------------
// instance.json names the running Metrr (and its helpers). Opening Metrr again brings the open
// window forward. If the other one is in the middle of closing, this one waits for it; if that
// one is stuck closing, it's ended (with its helpers) and Metrr opens normally.
let appAudioHost = null;
let secondary = false; // another Metrr is open: this one only hands over and exits
const instanceFile = path.join(app.getPath('userData'), 'instance.json');
let instanceExtra = {};
function writeInstance(extra) {
  if (extra) instanceExtra = { ...instanceExtra, ...extra };
  try {
    fs.mkdirSync(path.dirname(instanceFile), { recursive: true });
    fs.writeFileSync(instanceFile, JSON.stringify({ pid: process.pid, exe: process.execPath, helpers: appAudioHost?.pids() || [], ...instanceExtra }));
  } catch {
    /* best effort */
  }
}
function clearInstance() {
  try {
    fs.rmSync(instanceFile, { force: true });
  } catch {
    /* best effort */
  }
}
function readInstance() {
  try {
    return JSON.parse(fs.readFileSync(instanceFile, 'utf8'));
  } catch {
    return null;
  }
}
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};
/** True if `pid` is still a Metrr process (Windows reuses process ids). */
function isMetrrProcess(pid, exe) {
  if (!pid || !isAlive(pid)) return false;
  if (process.platform !== 'win32') return true;
  try {
    const out = require('node:child_process').execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    return out.toLowerCase().includes(`"${path.basename(exe || process.execPath).toLowerCase()}"`);
  } catch {
    return false;
  }
}
function killTree(pid) {
  try {
    if (process.platform === 'win32') require('node:child_process').execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

const STUCK_CLOSING_MS = 12_000;
if (!app.requestSingleInstanceLock()) {
  secondary = true;
  const other = readInstance();
  if (other?.shuttingDownSince && isMetrrProcess(other.pid, other.exe)) {
    // The other Metrr is closing: wait for it (and end it if it's stuck), then open.
    const waitUntil = other.shuttingDownSince + STUCK_CLOSING_MS;
    const timer = setInterval(() => {
      if (isAlive(other.pid) && Date.now() < waitUntil) return;
      clearInterval(timer);
      if (isAlive(other.pid)) {
        killTree(other.pid);
        for (const pid of other.helpers || []) if (isMetrrProcess(pid, other.exe)) killTree(pid);
      }
      app.relaunch();
      app.exit(0);
    }, 250);
  } else {
    app.exit(0); // the open Metrr comes forward (second-instance below)
  }
} else {
  // A Metrr that didn't close cleanly last time may have left helpers behind: end them.
  const last = readInstance();
  if (last && last.pid !== process.pid && !isAlive(last.pid)) {
    for (const pid of last.helpers || []) if (isMetrrProcess(pid, last.exe)) killTree(pid);
  }
  writeInstance();
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

const runningMarker = path.join(app.getPath('userData'), 'running.lock');
const crashedLastTime = !secondary && fs.existsSync(runningMarker);
try {
  if (!secondary) {
    fs.mkdirSync(path.dirname(runningMarker), { recursive: true });
    fs.writeFileSync(runningMarker, String(Date.now()));
  }
} catch {
  /* best effort */
}
// Crash breadcrumbs: every camera, screen/window/game capture and audio device Metrr starts is
// noted here for its first 15 seconds (captures start on threads of their own, so a crash can
// come a moment after the start). If Metrr dies, the next launch knows what it was starting and
// keeps those paused, so the app still opens and you can see which source did it.
const startingFile = path.join(app.getPath('userData'), 'starting.json');
let crashSuspects = [];
if (crashedLastTime) {
  try {
    crashSuspects = JSON.parse(fs.readFileSync(startingFile, 'utf8'));
    if (!Array.isArray(crashSuspects)) crashSuspects = [];
  } catch {
    crashSuspects = [];
  }
}
try {
  if (!secondary) fs.rmSync(startingFile, { force: true });
} catch {
  /* best effort */
}
const recentStarts = new Map(); // key -> { key, label, kind, at }
const startedKeys = { video: new Set(), audio: new Set() };
const STARTING_WINDOW_MS = 15000;

function writeStarting() {
  try {
    if (recentStarts.size) fs.writeFileSync(startingFile, JSON.stringify([...recentStarts.values()]));
    else fs.rmSync(startingFile, { force: true });
  } catch {
    /* best effort */
  }
}

/** Note sources about to start (written to disk before the engine sees them). */
function noteStarting(kind, entries) {
  const current = new Set(entries.map((e) => e.key));
  // Something removed and added again starts again.
  for (const k of startedKeys[kind]) if (!current.has(k)) startedKeys[kind].delete(k);
  let added = false;
  for (const e of entries) {
    if (startedKeys[kind].has(e.key)) continue;
    startedKeys[kind].add(e.key);
    recentStarts.set(e.key, { ...e, kind, at: Date.now() });
    added = true;
  }
  if (!added) return false;
  writeStarting();
  setTimeout(() => {
    for (const [k, v] of recentStarts) if (Date.now() - v.at >= STARTING_WINDOW_MS) recentStarts.delete(k);
    writeStarting();
  }, STARTING_WINDOW_MS + 200);
  return true;
}

const NATIVE_VIDEO = ['display', 'window', 'game', 'camera'];
let traceAudio = false;
let traceVideo = false;
/** Native video sources the engine will run for this collection (hidden cameras stay off). */
function nativeVideoEntries(collection) {
  const shown = new Set([collection.current, collection.studio].filter(Boolean));
  const kept = new Set((collection.keepCameras || []).map((k) => k.device));
  const out = new Map();
  for (const scene of collection.scenes || []) {
    for (const item of scene.items || []) {
      const src = item.source;
      if (!src || !NATIVE_VIDEO.includes(src.type)) continue;
      if (src.type === 'camera' && src.deactivateWhenHidden !== false && !kept.has(src.device) && !(item.visible && shown.has(scene.id))) continue;
      const key = JSON.stringify(src);
      if (!out.has(key)) out.set(key, { key, label: item.name || src.type, type: src.type });
    }
  }
  return [...out.values()];
}

function clearRunningMarker() {
  try {
    fs.rmSync(runningMarker, { force: true });
    fs.rmSync(startingFile, { force: true });
  } catch {
    /* best effort */
  }
}
function logCrash(what, details) {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'app.log'), `[${new Date().toISOString()}] ${what}: ${JSON.stringify(details)}\n`);
  } catch {
    /* best effort */
  }
}
/** Step-by-step notes for the risky moments (imports, starting devices), written at once so the
 *  last line survives a crash or a freeze. */
function trace(step, details = '') {
  logCrash(step, details);
}
app.on('child-process-gone', (_e, details) => logCrash('child process gone', details));
app.on('render-process-gone', (_e, _wc, details) => logCrash('window process gone', details));
process.on('uncaughtException', (err) => logCrash('main error', String(err?.stack || err).slice(0, 2000)));
process.on('unhandledRejection', (err) => logCrash('main promise error', String(err?.stack || err).slice(0, 2000)));

// Bug report: built when asked, shown to you first, saved only where you choose.
ipcMain.handle('app:bug-report', () => {
  const { buildReport } = require('./bug-report');
  // (screen comes from the top of the file)
  return buildReport({ app, screen, settings, collection: lastCollection, gpu, engineError: engineStartError, logDir, crashedLastTime });
});
ipcMain.handle('app:save-report', async (_e, text) => {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Save bug report',
    defaultPath: path.join(app.getPath('desktop'), `Metrr bug report ${stamp}.txt`),
    filters: [{ name: 'Text', extensions: ['txt'] }],
  });
  if (canceled || !filePath) return null;
  fs.writeFileSync(filePath, String(text));
  shell.showItemInFolder(filePath);
  return filePath;
});

ipcMain.handle('app:open-logs', () => {
  fs.mkdirSync(logDir, { recursive: true });
  return shell.openPath(logDir);
});

ipcMain.handle('app:init', async () => {
  // Put back missing files before the engine ever tries to load them.
  const initialCollection = readJson('scenes.json', null);
  let vaultReport = null;
  if (initialCollection) {
    vaultReport = await vault.restoreMissing(initialCollection).catch(() => null);
    if (vaultReport?.relinked.length) writeJson('scenes.json', initialCollection);
    lastCollection = initialCollection;
  }
  let displays = [];
  if (engine) {
    try {
      displays = engine.listDisplays();
    } catch {
      displays = [];
    }
  }
  return {
    platform: process.platform,
    engine: {
      loaded: Boolean(engine),
      loadError: engineLoadError,
      // Installed copy: a missing engine is a broken install, not a build step for a developer.
      packaged: app.isPackaged,
      startError: engineStartError,
      version: engine ? engine.engineVersion() : null,
      captureSupported: engine ? engine.captureSupported() : false,
      gpu,
    },
    displays,
    settings: publicSettings(),
    collection: initialCollection,
    vaultReport,
    crashedLastTime,
    crashSuspects,
  };
});

ipcMain.handle('displays:list', () => (engine ? engine.listDisplays() : []));

ipcMain.handle('cameras:list', async () => {
  try {
    return engine ? await engine.listCameras() : [];
  } catch {
    return [];
  }
});

ipcMain.handle('audio:devices', () => (engine ? engine.listAudioDevices() : { inputs: [], outputs: [] }));
ipcMain.handle('audio:apps', async () => {
  try {
    return engine ? await engine.listAudioApps() : [];
  } catch {
    return [];
  }
});
function syncAppAudio(sources) {
  if (!engine || !gpu) return;
  if (!appAudioHost) {
    const { AppAudioHost } = require('./app-audio-host');
    appAudioHost = new AppAudioHost(engine, enginePath, logCrash, () => writeInstance());
  }
  appAudioHost.sync(sources.filter((a) => a.kind === 'app').map((a) => ({ id: a.id, device: a.device || '', name: a.name })));
}

let lastEngineAudio = null;
let lastEngineCollection = null;
let editable = null; // the editable recording in progress

ipcMain.handle('audio:set', (_e, json) => {
  try {
    lastEngineAudio = JSON.parse(json);
    editable?.noteAudio(lastEngineAudio);
    clipHistory.noteAudio(lastEngineAudio);
    if (settings.captions?.enabled) applyCaptionsSoon();
    const { sources = [] } = lastEngineAudio;
    const entries = sources.map((a) => ({ key: `audio:${a.kind}:${a.device || ''}`, label: a.name || a.kind, type: a.kind }));
    if (noteStarting('audio', entries)) {
      traceAudio = true;
      trace('audio: starting', entries.map((e) => `${e.label} [${e.type}] ${e.key.split(':').slice(2).join(':') || 'default'}`));
    }
  } catch {
    /* the engine reports bad input itself */
  }
  if (engine && gpu) engine.setAudio(json);
  try {
    syncAppAudio(JSON.parse(json).sources || []);
  } catch (e) {
    logCrash('app audio host', String(e?.message || e));
  }
  if (traceAudio) {
    trace('audio: engine accepted it');
    traceAudio = false;
  }
});
ipcMain.handle('audio:levels', () => (engine && gpu ? engine.getAudioLevels() : null));

let encoderList = null;
ipcMain.handle('encoders:list', async () => {
  if (!engine) return [];
  if (!encoderList) encoderList = await engine.listEncoders();
  return encoderList;
});

/** An encoder setting: "auto", a kind ("nvenc"), or a kind on one GPU ("nvenc:1", 0.24). */
function isEncoderId(v) {
  return typeof v === 'string' && /^(auto|nvenc|amf|qsv|vt|x264)(:\d{1,2})?$/.test(v);
}

// --- Encoder devices and load (0.24) -------------------------------------------------------------------
// Each GPU that can encode, by name, and how busy its video encoder is (Windows' "Video Encode"
// counters, the same as Task Manager's graph). Probed once; the load is read every second while
// Metrr runs and sent to the window for the stats panel.
let encoderDevices = null;
async function listEncoderDevices() {
  if (encoderDevices) return encoderDevices;
  if (!engine?.listEncoderDevices) return [];
  try {
    encoderDevices = await engine.listEncoderDevices();
  } catch (err) {
    trace('encoder devices failed', String(err?.message || err));
    encoderDevices = [];
  }
  trace('encoder devices', encoderDevices.map((d) => `${d.id} ${d.name} [${d.codecs.join(',')}]`));
  return encoderDevices;
}
ipcMain.handle('encoders:devices', () => listEncoderDevices());

/** "nvenc" / "nvenc:1" / "" → the device id an output reports ("nvenc:0"), for matching. */
const deviceIdOf = (enc = '') => (/^(nvenc|amf|qsv)$/.test(enc) ? `${enc}:0` : enc);

let encoderLoadNow = []; // [{ id, name, percent, outputs: [ids] }]
function readEncoderLoad() {
  if (!engine?.encoderLoad || !encoderDevices?.length) return [];
  let raw = [];
  let outs = [];
  try {
    raw = engine.encoderLoad();
    outs = (engine.getStatus().outputs || []).filter((o) => !['stopped', 'error'].includes(o.state));
  } catch {
    return encoderLoadNow;
  }
  const byLuid = new Map(raw.map((r) => [r.luid, r.percent]));
  encoderLoadNow = encoderDevices.map((d) => ({
    id: d.id,
    name: d.name,
    percent: Math.round(byLuid.get(d.luid) ?? 0),
    outputs: outs.filter((o) => o.device === d.id).map((o) => o.id),
  }));
  return encoderLoadNow;
}
app.whenReady().then(() => {
  setTimeout(() => listEncoderDevices().catch(() => {}), 4000); // after startup settles
  setInterval(() => {
    const load = encoderDevices?.length ? readEncoderLoad() : [];
    if (load.length && win && !win.isDestroyed()) win.webContents.send('encoder:load', load);
    guardStream(load);
  }, 1000).unref?.();
});
ipcMain.handle('encoders:load', () => encoderLoadNow);

// --- The stream comes first (0.24) -------------------------------------------------------------------
// If the stream drops frames because its encoder is flat out and the replay buffer shares that
// encoder, stop the buffer's separate sources, then the buffer, and say so (see stream-guard.js).
const { StreamGuard } = require('./stream-guard');
const streamGuard = new StreamGuard();
let guarding = false;
function guardStream(load) {
  if (!engine || guarding) return;
  let outs;
  try {
    outs = (engine.getStatus().outputs || []).filter((o) => !['stopped', 'error'].includes(o.state));
  } catch {
    return;
  }
  const keyOf = (o) => o.device || encoderIdOf(o.encoder);
  const st = outs.find((o) => o.id === 'stream' && o.state === 'live');
  const decision = streamGuard.step({
    now: Date.now(),
    stream: st ? { frames: st.frames, dropped: st.dropped, kbps: st.kbps, targetKbps: (st.trackKbps || []).length > 1 ? 0 : settings.streamBitrateKbps, key: keyOf(st) } : null,
    load: Object.fromEntries(load.map((d) => [d.id, d.percent])),
    replay: outs.filter((o) => o.id === 'replay' || o.id.startsWith('replay-iso')).map((o) => ({ id: o.id, key: keyOf(o) })),
  });
  if (!decision) return;
  guarding = true;
  trace('stream guard', decision);
  const done = (message) => {
    toWindow('encoder:guard', { action: decision.action, message });
    guarding = false;
  };
  if (decision.action === 'drop-isos') {
    replayIsosHeld = true;
    syncReplayIsos().then(() => done(`${decision.reason} To keep the stream smooth, the replay buffer stopped keeping sources on their own; clips still get the full program. It comes back the next time the replay buffer starts.`), () => done(decision.reason));
  } else {
    stopReplay().then(() => done(`${decision.reason} To keep the stream smooth, the replay buffer stopped. Turn it back on when you're ready, or set Settings → Output → Recording encoder to another GPU.`), () => done(decision.reason));
  }
}

// ---------------------------------------------------------------------------
// Asset vault: file backups, missing-file restore, snapshots, packs
// ---------------------------------------------------------------------------

const os = require('node:os');
const { Vault } = require('./vault');

const vault = new Vault(path.join(app.getPath('userData'), 'vault'));
let lastCollection = null;
let backupTimer = null;

ipcMain.handle('collection:save', (_e, collection) => {
  writeJson('scenes.json', collection);
  lastCollection = collection;
  vault.snapshot(collection);
  clearTimeout(backupTimer);
  backupTimer = setTimeout(() => vault.backup(collection).catch(() => {}), 3000);
});

// While Metrr runs, put back any file that disappears (a folder cleaned up, a drive re-lettered).
setInterval(async () => {
  if (!lastCollection || !win || win.isDestroyed()) return;
  const report = await vault.restoreMissing(lastCollection).catch(() => null);
  if (report && (report.restored.length || report.relinked.length)) {
    win.webContents.send('vault:restored', { ...report, collection: report.relinked.length ? lastCollection : null });
  }
}, 30_000);

ipcMain.handle('vault:snapshots', () => vault.listSnapshots());
ipcMain.handle('vault:snapshot-now', (_e, label) => (lastCollection ? vault.snapshot(lastCollection, { force: true, label: String(label || 'manual') }) : null));

// ---------------------------------------------------------------------------
// OBS import
// ---------------------------------------------------------------------------

const obsImport = require('./importers/obs');
const safeCall = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

// OBS keeps its scene collections in %APPDATA% (Windows), ~/Library/Application Support (macOS).
const slobsImport = require('./importers/streamlabs');
// Streamlabs Desktop's collections are listed with OBS's (0.23): the same importer reads both.
ipcMain.handle('import:obs-list', () => [...obsImport.findObsCollections(app.getPath('appData')), ...slobsImport.findStreamlabsCollections(app.getPath('appData'))]);
ipcMain.handle('import:obs-browse', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose an OBS or Streamlabs scene collection (.json)',
    properties: ['openFile'],
    filters: [{ name: 'Scene collection', extensions: ['json'] }],
  });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('import:pick-folder', async () => {
  const result = await dialog.showOpenDialog(win, { title: 'Folder with the overlay pack’s files', properties: ['openDirectory'] });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('import:obs-run', async (_e, file, options = {}) => {
  trace('import: reading', path.basename(String(file)));
  let obs = JSON.parse(fs.readFileSync(String(file), 'utf8'));
  // A Streamlabs Desktop collection: turned into OBS's shape first (same source types inside).
  const slobsNotes = [];
  if (slobsImport.isStreamlabs(obs)) {
    const listed = slobsImport.findStreamlabsCollections(app.getPath('appData')).find((c) => c.path === String(file));
    obs = slobsImport.toObs(obs, listed?.name || path.basename(String(file), '.json'), slobsNotes);
    trace('import: Streamlabs collection', { sources: obs.sources.length });
  }
  const ids = obsImport.endpointIds(obs);
  let names = [];
  try {
    trace('import: looking up audio device names', ids.length);
    names = engine && ids.length ? await engine.audioEndpointNames(ids) : [];
  } catch (e) {
    trace('import: audio device names failed', String(e?.message || e));
    names = [];
  }
  trace('import: listing displays');
  const displays = engine ? safeCall(() => engine.listDisplays(), []) : [];
  trace('import: listing cameras');
  let cameras = [];
  try {
    cameras = engine ? await engine.listCameras() : [];
  } catch (e) {
    trace('import: cameras failed', String(e?.message || e));
  }
  trace('import: converting', { displays: displays.length, cameras: cameras.length });
  const safe = (fn, fallback) => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  const env = {
    baseDir: path.dirname(String(file)),
    extraDirs: options.searchDir ? [String(options.searchDir)] : [],
    canvas: { w: settings.canvasWidth || 1920, h: settings.canvasHeight || 1080 },
    displays,
    cameras,
    endpointNames: new Map(ids.map((id, i) => [id, names[i] || ''])),
    imageSize: (p) => {
      const size = nativeImage.createFromPath(p).getSize();
      return size.width > 0 ? { w: size.width, h: size.height } : null;
    },
    nestedAsBundles: options.bundles !== false,
  };
  const result = obsImport.convertObs(obs, env);
  if (slobsNotes.length && result.report) result.report.notes = [...(result.report.notes || []), ...slobsNotes];
  trace('import: converted', result.report && { scenes: result.report.scenes, sources: result.report.sources, audio: result.report.audio });
  return result;
});
ipcMain.handle('vault:restore-snapshot', (_e, name) => {
  const restored = vault.readSnapshot(String(name));
  if (lastCollection) vault.snapshot(lastCollection, { force: true, label: 'before restore' });
  writeJson('scenes.json', restored);
  lastCollection = restored;
  return true;
});
ipcMain.handle('vault:open', () => {
  fs.mkdirSync(vault.root, { recursive: true });
  return shell.openPath(vault.root);
});
ipcMain.handle('vault:export', async (_e, sceneIds) => {
  if (!lastCollection) throw new Error('Nothing to export yet.');
  const result = await dialog.showSaveDialog(win, {
    title: 'Export scenes',
    defaultPath: path.join(app.getPath('documents'), 'Metrr scenes.metrrpack'),
    filters: [{ name: 'Metrr pack', extensions: ['metrrpack'] }],
  });
  if (result.canceled || !result.filePath) return null;
  const out = await vault.exportPack(lastCollection, sceneIds || null, result.filePath, os.tmpdir());
  return { ...out, path: result.filePath };
});
ipcMain.handle('vault:import', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Import a Metrr pack',
    properties: ['openFile'],
    filters: [{ name: 'Metrr pack', extensions: ['metrrpack'] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  if (lastCollection) vault.snapshot(lastCollection, { force: true, label: 'before import' });
  const into = path.join(app.getPath('userData'), 'imported', `${path.basename(result.filePaths[0], '.metrrpack')}-${Date.now()}`);
  return vault.importPack(result.filePaths[0], into);
});

// ---------------------------------------------------------------------------
// Browser sources (pages rendered off-screen here, frames pushed to the engine)
// ---------------------------------------------------------------------------

const { BrowserSources } = require('./browser-sources');

let lastInteractFrame = 0;
const browserSources = new BrowserSources({
  engine: () => (engine && gpu ? engine : null),
  communitySnapshot: () => community.snapshot(),
  fps: () => settings.fps || 30,
  onFrame: (id, image) => {
    // Mirror the page into the Interact window at up to ~20 fps.
    const now = Date.now();
    if (now - lastInteractFrame < 50 || !win || win.isDestroyed()) return;
    lastInteractFrame = now;
    const size = image.getSize();
    win.webContents.send('browser:frame', { id, width: size.width, height: size.height, jpeg: image.toJPEG(75) });
  },
});

ipcMain.handle('engine:set-collection', (_e, json) => {
  let parsed = null;
  try {
    parsed = JSON.parse(json);
    lastEngineCollection = parsed;
    editable?.note(parsed);
    clipHistory.note(parsed);
    if (replayIsos.length || (settings.editableRecording && outputRunning('replay'))) syncReplayIsosSoon();
    const entries = nativeVideoEntries(parsed);
    if (noteStarting('video', entries)) {
      traceVideo = true;
      trace('scenes: starting', entries.map((e) => `${e.label} [${e.type}]`));
    }
  } catch {
    /* the engine reports bad input itself */
  }
  if (engine && gpu) engine.setCollection(json);
  if (traceVideo) {
    trace('scenes: engine accepted it');
    traceVideo = false;
  }
  try {
    browserSources.sync(parsed || JSON.parse(json));
  } catch (err) {
    logCrash('browser sources', String(err && err.message));
  }
});
ipcMain.handle('browser:refresh', (_e, id) => browserSources.refresh(String(id)));
ipcMain.handle('browser:interact', (_e, id) => browserSources.setInteract(id ? String(id) : null));
ipcMain.handle('browser:input', (_e, id, event) => browserSources.sendInput(String(id), event));

// ---------------------------------------------------------------------------
// Hotkeys: work while another app (your game) has focus. The UI sends the full list each time it
// changes; one key can drive several actions.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Twitch chat (read-only, no login) for the giveaway widget
// ---------------------------------------------------------------------------

let twitchChat = null;
ipcMain.handle('sound:play', async (_e, file, volume) => {
  if (!engine || !gpu) throw new Error('The engine isn’t running');
  await engine.playSound(String(file), Number(volume) || 1);
});
ipcMain.handle('sound:stop', () => engine?.stopSounds());
ipcMain.handle('sound:playing', () => (engine ? engine.soundsPlaying() : 0));

ipcMain.handle('chat:join', (_e, channel) => {
  if (!twitchChat) {
    const { TwitchChat } = require('./twitch-chat');
    const send = (ch, data) => {
      if (win && !win.isDestroyed()) win.webContents.send(ch, data);
    };
    twitchChat = new TwitchChat((m) => send('chat:message', m), (st) => send('chat:status', st));
  }
  twitchChat.join(String(channel || ''));
});

/**
 * Keys you type with: a letter, digit, symbol, Space, Enter or Tab, alone or with just Shift.
 * Windows hands a global hotkey to Metrr instead of the app in front, so taking one of these
 * (Shift+S is a capital S) would stop you typing it anywhere while Metrr runs. These only work
 * while Metrr's window is in front.
 */
function isTypingKey(accel) {
  const parts = String(accel).split('+');
  const key = parts.pop();
  if (parts.some((m) => m !== 'Shift')) return false;
  return /^([A-Za-z0-9]|Space|Enter|Tab|Backspace|[-=\[\];',./\\`])$/.test(key);
}

ipcMain.handle('hotkeys:set', (_e, list) => {
  globalShortcut.unregisterAll();
  const byKey = new Map();
  const local = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    const accel = String(entry?.accel || '').trim();
    const id = String(entry?.id || '');
    if (!accel || !id) continue;
    if (isTypingKey(accel)) {
      local.add(accel);
      continue;
    }
    if (!byKey.has(accel)) byKey.set(accel, []);
    byKey.get(accel).push(id);
  }
  const failed = [];
  for (const [accel, ids] of byKey) {
    let ok = false;
    try {
      ok = globalShortcut.register(accel, () => {
        if (win && !win.isDestroyed()) win.webContents.send('hotkey', ids);
      });
    } catch {
      ok = false;
    }
    // Usually another app already owns that key.
    if (!ok) failed.push(accel);
  }
  return { failed, local: [...local] };
});

ipcMain.handle('engine:status', () => (engine && gpu ? engine.getStatus() : null));

// Canvas size / FPS changes need a fresh render thread.
ipcMain.handle('settings:update', async (_e, patch) => {
  const restartKeys = ['canvasWidth', 'canvasHeight', 'fps'];
  const needsRestart = restartKeys.some((k) => patch[k] !== undefined && patch[k] !== settings[k]);
  if (patch.fps !== undefined && patch.fps !== settings.fps) browserSources.setFps(patch.fps);
  const plain = ['bitrateKbps', 'recordFormat', 'recordTracks', 'encoder', 'streamBitrateKbps', 'streamTrack', 'vodTrack', 'editableRecording', 'editableOnlyLive'];
  if (['h264', 'hevc', 'av1'].includes(patch.recordCodec)) settings.recordCodec = patch.recordCodec;
  // "nvenc:1" = the second NVIDIA GPU (0.24); plain "nvenc" = the first.
  for (const k of ['recordEncoder', 'isoEncoder']) if (patch[k] === '' || isEncoderId(patch[k])) settings[k] = patch[k];
  if (patch.encoder !== undefined && !isEncoderId(patch.encoder)) delete patch.encoder;
  if (['auto', 'canvas', '1080', '720'].includes(patch.streamResolution)) settings.streamResolution = patch.streamResolution;
  if (Number.isFinite(patch.segmentMinutes)) settings.segmentMinutes = Math.round(Math.min(720, Math.max(0, patch.segmentMinutes)));
  if (patch.replay && typeof patch.replay === 'object') {
    const r = patch.replay;
    if (Number.isFinite(r.seconds)) settings.replay.seconds = Math.round(Math.min(600, Math.max(5, r.seconds)));
    if (typeof r.autoStart === 'boolean') settings.replay.autoStart = r.autoStart;
    if (typeof r.openInCutline === 'boolean') settings.replay.openInCutline = r.openInCutline;
    if (typeof r.cutlinePath === 'string') settings.replay.cutlinePath = r.cutlinePath.trim().slice(0, 500);
    if (typeof r.hotkey === 'string') settings.replay.hotkey = r.hotkey.slice(0, 60);
    if (['stream', 'high'].includes(r.quality)) settings.replay.quality = r.quality;
    if (typeof r.isosOnlyWhileRecording === 'boolean') settings.replay.isosOnlyWhileRecording = r.isosOnlyWhileRecording;
    if (Number.isFinite(r.clipSeconds)) settings.replay.clipSeconds = Math.round(Math.min(600, Math.max(5, r.clipSeconds)));
    if (Number.isFinite(r.clipAfter)) settings.replay.clipAfter = Math.round(Math.min(60, Math.max(0, r.clipAfter)));
    if (typeof r.twitchMarker === 'boolean') settings.replay.twitchMarker = r.twitchMarker;
    if (typeof r.twitchClip === 'boolean') settings.replay.twitchClip = r.twitchClip;
  }
  if (patch.captions && typeof patch.captions === 'object') {
    const c = patch.captions;
    if (typeof c.enabled === 'boolean') settings.captions.enabled = c.enabled;
    if (typeof c.strip === 'string') settings.captions.strip = c.strip.slice(0, 100);
    if (typeof c.toStream === 'boolean') settings.captions.toStream = c.toStream;
    if (typeof c.srt === 'boolean') settings.captions.srt = c.srt;
    if (typeof c.hidden === 'string') settings.captions.hidden = c.hidden.slice(0, 2000);
    applyCaptionsSoon();
  }
  if (typeof patch.clipsFolder === 'string') {
    settings.clipsFolder = patch.clipsFolder.trim().slice(0, 500);
    writeSuiteSoon();
  }
  if (Array.isArray(patch.destinations)) settings.destinations = cleanDestinations(patch.destinations);
  if (typeof patch.setupDone === 'boolean') settings.setupDone = patch.setupDone;
  for (const key of [...restartKeys, ...plain]) {
    if (patch[key] !== undefined) settings[key] = patch[key];
  }
  if (patch.features && typeof patch.features === 'object') {
    // Only "off" switches are kept; anything not listed is on.
    settings.features = Object.fromEntries(Object.entries(patch.features).filter(([k, v]) => /^[a-z]{2,16}$/.test(k) && v === false));
  }
  if (patch.streamInfo && typeof patch.streamInfo === 'object') {
    const si = patch.streamInfo;
    const id = (v) => String(v).trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 100);
    if (typeof si.twitchClientId === 'string') settings.streamInfo.twitchClientId = id(si.twitchClientId);
    if (typeof si.kickClientId === 'string') settings.streamInfo.kickClientId = id(si.kickClientId);
    if (typeof si.kickClientSecret === 'string' && si.kickClientSecret.trim()) settings.streamInfo.kickClientSecretEnc = seal(si.kickClientSecret.trim());
  }
  if (patch.vertical && typeof patch.vertical === 'object') {
    const v = patch.vertical;
    if (['youtube', 'tiktok', 'custom'].includes(v.service)) settings.vertical.service = v.service;
    if (typeof v.server === 'string') settings.vertical.server = v.server.trim().slice(0, 500);
    if (typeof v.key === 'string' && v.key.trim()) settings.vertical.keyEnc = seal(v.key.trim());
    if (v.clearKey) settings.vertical.keyEnc = '';
    if (Number.isFinite(v.bitrateKbps)) settings.vertical.bitrateKbps = Math.round(Math.min(50000, Math.max(500, v.bitrateKbps)));
    if (typeof v.recordWithMain === 'boolean') settings.vertical.recordWithMain = v.recordWithMain;
  }
  if (patch.stream) {
    if (patch.stream.service !== undefined) settings.stream.service = patch.stream.service;
    if (patch.stream.server !== undefined) settings.stream.server = patch.stream.server;
    if (typeof patch.stream.key === 'string' && patch.stream.key.trim()) saveStreamKey(patch.stream.key.trim());
    if (patch.stream.clearKey) saveStreamKey('');
    if (patch.stream.enhanced !== undefined) settings.stream.enhanced = Boolean(patch.stream.enhanced);
    if (patch.stream.dualFormat !== undefined) settings.stream.dualFormat = Boolean(patch.stream.dualFormat);
    if (patch.stream.maxTracks !== undefined) settings.stream.maxTracks = Math.max(0, Math.min(8, Math.round(Number(patch.stream.maxTracks) || 0)));
    if (patch.stream.maxKbps !== undefined) settings.stream.maxKbps = Math.max(0, Math.min(100000, Math.round(Number(patch.stream.maxKbps) || 0)));
  }
  writeJson('settings.json', settings);
  if (needsRestart && engine) {
    if (gpu) await engine.stopEngine();
    await startEngine();
  }
  return { settings: publicSettings(), gpu, startError: engineStartError };
});

// --- Profiles (0.19): named sets of stream + output settings, switched from the top bar ---------
const PROFILE_KEYS = ['stream', 'streamBitrateKbps', 'streamResolution', 'streamTrack', 'vodTrack', 'encoder', 'recordEncoder', 'isoEncoder', 'bitrateKbps', 'audioBitrateKbps', 'recordFormat', 'recordCodec', 'recordTracks', 'segmentMinutes', 'destinations', 'vertical', 'canvasWidth', 'canvasHeight', 'fps'];
const snapshotProfile = () => JSON.parse(JSON.stringify(Object.fromEntries(PROFILE_KEYS.map((k) => [k, settings[k]]))));
const busyOutputs = () => ['stream', 'record', 'stream-v', 'record-v'].some((id) => outputRunning(id));

async function switchProfile(id) {
  const target = settings.profiles.find((p) => p.id === id);
  if (!target) throw new Error('No such profile');
  if (target.id === settings.activeProfile) return publicSettings();
  if (busyOutputs()) throw new Error('Stop streaming and recording to switch profiles.');
  const current = settings.profiles.find((p) => p.id === settings.activeProfile);
  if (current) current.values = snapshotProfile();
  const before = { w: settings.canvasWidth, h: settings.canvasHeight, fps: settings.fps };
  if (target.values) for (const k of PROFILE_KEYS) if (target.values[k] !== undefined) settings[k] = JSON.parse(JSON.stringify(target.values[k]));
  settings.activeProfile = target.id;
  writeJson('settings.json', settings);
  if (engine && (before.w !== settings.canvasWidth || before.h !== settings.canvasHeight || before.fps !== settings.fps)) {
    browserSources.setFps(settings.fps);
    if (gpu) await engine.stopEngine();
    await startEngine();
  }
  return publicSettings();
}

const settingsReply = () => ({ settings: publicSettings(), gpu, startError: engineStartError });
ipcMain.handle('profile:switch', async (_e, id) => {
  await switchProfile(String(id));
  return settingsReply();
});
ipcMain.handle('profile:create', (_e, name) => {
  const current = settings.profiles.find((p) => p.id === settings.activeProfile);
  if (current) current.values = snapshotProfile();
  const p = { id: Math.random().toString(36).slice(2, 10), name: String(name || 'New profile').trim().slice(0, 40) || 'New profile', values: snapshotProfile() };
  settings.profiles.push(p);
  settings.activeProfile = p.id;
  writeJson('settings.json', settings);
  return settingsReply();
});
ipcMain.handle('profile:rename', (_e, id, name) => {
  const p = settings.profiles.find((x) => x.id === id);
  if (p && String(name).trim()) p.name = String(name).trim().slice(0, 40);
  writeJson('settings.json', settings);
  return settingsReply();
});
ipcMain.handle('profile:delete', async (_e, id) => {
  if (settings.profiles.length <= 1) throw new Error('Keep at least one profile.');
  if (id === settings.activeProfile) await switchProfile(settings.profiles.find((p) => p.id !== id).id);
  settings.profiles = settings.profiles.filter((p) => p.id !== id);
  writeJson('settings.json', settings);
  return settingsReply();
});

// --- Setup wizard: upload test (0.19) ------------------------------------------------------------
// Twitch takes a stream key with ?bandwidthtest=true and doesn't show it to anyone. We send a
// high bitrate for a few seconds and see how much actually gets out.
ipcMain.handle('wizard:bandwidth', async (_e, keyIn) => {
  const key = String(keyIn || '').trim() || (settings.stream.service === 'twitch' ? loadStreamKey() : '');
  if (!key) throw new Error('A Twitch stream key is needed for the test.');
  if (outputRunning('stream')) throw new Error('Stop streaming first.');
  const eng = requireEngine();
  const id = 'stream-bwtest';
  const tryKbps = 12000;
  await eng.startOutput({ id, url: `${SERVICE_SERVERS.twitch}/${key}?bandwidthtest=true`, encoder: settings.encoder, bitrateKbps: tryKbps, audioBitrateKbps: 160, tracks: [0] });
  const samples = [];
  let dropped = 0;
  let error = null;
  const started = Date.now();
  try {
    while (Date.now() - started < 14000) {
      await new Promise((r) => setTimeout(r, 500));
      const o = (eng.getStatus().outputs || []).find((x) => x.id === id);
      if (!o) break;
      if (o.error) {
        error = o.error;
        break;
      }
      if (Date.now() - started > 4000 && o.state === 'live') samples.push(o.kbps);
      dropped = o.dropped;
    }
  } finally {
    await eng.stopOutput(id).catch(() => {});
  }
  if (error) throw new Error(error);
  if (samples.length < 4) throw new Error('Twitch didn\u2019t accept the test stream. Check the stream key.');
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  return { kbps: Math.round(median), tried: tryKbps, dropped, limited: dropped > 0 || median < tryKbps * 0.85 };
});

// --- Projector (0.19): program / Studio edit scene / vertical canvas, full screen or windowed ----
ipcMain.handle('projector:displays', () => {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({ id: d.id, label: `Display ${i + 1}${d.id === primary ? ' (main)' : ''}`, width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) }));
});
ipcMain.handle('projector:open', (_e, kind, displayId) => {
  kind = ['program', 'studio', 'vertical', 'multiview'].includes(kind) ? kind : 'program';
  const display = displayId != null ? screen.getAllDisplays().find((d) => d.id === displayId) : null;
  const vertical = kind === 'vertical';
  const w = new BrowserWindow({
    title: `Metrr Studio: ${{ program: 'Program', studio: 'Preview', vertical: 'Vertical', multiview: 'Multiview' }[kind]} projector`,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    ...(display ? { ...display.bounds, frame: false, fullscreen: true } : { width: vertical ? 540 : kind === 'multiview' ? 1280 : 960, height: vertical ? 960 : kind === 'multiview' ? 760 : 540 }),
    webPreferences: { preload: path.join(__dirname, 'projector', 'preload.js'), contextIsolation: true, sandbox: true },
  });
  projectors.set(w, kind);
  w.on('closed', () => {
    projectors.delete(w);
    if (kind === 'multiview') tellMultiviewProjectors();
  });
  if (kind === 'multiview') {
    w.webContents.on('did-finish-load', () => multiviewState && w.webContents.send('projector:mvstate', multiviewState));
    tellMultiviewProjectors();
  }
  w.loadFile(path.join(__dirname, 'projector', 'projector.html'), { query: { kind } });
  return true;
});
// Pop-out chat (0.20): one window, remembered where you left it.
ipcMain.handle('chat:popout', () => {
  const open = [...chatWindows].find((w) => !w.isDestroyed());
  if (open) {
    if (open.isMinimized()) open.restore();
    open.focus();
    return true;
  }
  const b = settings.chatWindow && typeof settings.chatWindow === 'object' ? settings.chatWindow : {};
  const onScreen = Number.isFinite(b.x) && screen.getAllDisplays().some((d) => b.x >= d.bounds.x - 50 && b.y >= d.bounds.y - 50 && b.x < d.bounds.x + d.bounds.width - 50 && b.y < d.bounds.y + d.bounds.height - 50);
  const w = new BrowserWindow({
    title: 'Metrr Studio: Chat',
    backgroundColor: '#12141b',
    autoHideMenuBar: true,
    width: Math.max(280, Math.min(2400, Number(b.width) || 420)),
    height: Math.max(300, Math.min(2000, Number(b.height) || 720)),
    ...(onScreen ? { x: b.x, y: b.y } : {}),
    minWidth: 260,
    minHeight: 260,
    icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'chat-window', 'preload.js'), contextIsolation: true, sandbox: true },
  });
  chatWindows.add(w);
  const remember = () => {
    if (w.isDestroyed() || w.isMinimized() || w.isFullScreen()) return;
    settings.chatWindow = w.getBounds();
    writeJson('settings.json', settings);
  };
  let t = null;
  const later = () => { clearTimeout(t); t = setTimeout(remember, 600); };
  w.on('move', later);
  w.on('resize', later);
  w.on('closed', () => { clearTimeout(t); chatWindows.delete(w); });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.loadFile(path.join(__dirname, 'chat-window', 'chat.html'));
  return true;
});
ipcMain.handle('chat:pin', (e, on) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w && chatWindows.has(w)) w.setAlwaysOnTop(Boolean(on), 'floating');
  return Boolean(on);
});
ipcMain.on('multiview:state', (_e, st) => {
  multiviewState = st;
  for (const [w, k] of projectors) if (k === 'multiview' && !w.isDestroyed()) w.webContents.send('projector:mvstate', st);
});
ipcMain.on('projector:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close());
ipcMain.on('projector:fullscreen', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w) w.setFullScreen(!w.isFullScreen());
});

// --- Which encoder each output uses, and how busy the encoders are (0.21.1) -------------------------
/** "NVIDIA NVENC H.264 × 7 tracks" → "nvenc"; "" when unknown. */
function encoderIdOf(name = '') {
  if (/NVENC/i.test(name)) return 'nvenc';
  if (/AMF/i.test(name)) return 'amf';
  if (/QuickSync|QSV/i.test(name)) return 'qsv';
  if (/VideoToolbox/i.test(name)) return 'vt';
  if (/x264|x265|Software|SVT/i.test(name)) return 'x264';
  return '';
}
/** The encoder for recordings ('record') or sources on their own ('iso'). */
function encoderFor(kind) {
  const record = settings.recordEncoder || settings.encoder;
  return kind === 'iso' ? settings.isoEncoder || record : record;
}
/** Video encodes running now, by encoder: an Enhanced Broadcasting stream counts each track. */
function encodeLoad() {
  const load = { total: 0, by: {} };
  try {
    for (const o of engine?.getStatus().outputs || []) {
      if (['stopped', 'error'].includes(o.state) || !o.encoder) continue;
      const n = Number(/× (\d+) tracks/.exec(o.encoder)?.[1]) || 1;
      const id = o.device || encoderIdOf(o.encoder) || 'other';
      load.total += n;
      load.by[id] = (load.by[id] || 0) + n;
    }
  } catch {
    /* engine busy: report nothing */
  }
  return load;
}
/** The encoder the running stream uses, or ''. */
const streamEncoderId = () => {
  try {
    const o = (engine?.getStatus().outputs || []).find((x) => x.id === 'stream' && !['stopped', 'error'].includes(x.state));
    return o?.device || encoderIdOf(o?.encoder);
  } catch {
    return '';
  }
};
/**
 * Start a recording output on its chosen encoder. If that one can't open (no AMD graphics, say),
 * fall back to the stream's encoder and say so, rather than not recording at all.
 */
async function startOnEncoder(opts, notices) {
  try {
    return await requireEngine().startOutput(opts);
  } catch (err) {
    if (!opts.encoder || opts.encoder === settings.encoder) throw err;
    trace('recording encoder fallback', { wanted: opts.encoder, error: String(err?.message || err) });
    notices.push(`The recording couldn't use the encoder chosen in Settings → Output (${String(err?.message || err).replace(/\.?$/, '')}), so it uses the stream's.`);
    return requireEngine().startOutput({ ...opts, encoder: settings.encoder, preset: undefined });
  }
}
/**
 * NVENC preset for a recording: Metrr's default, or p4 when the recording shares the encoder with
 * an Enhanced Broadcasting stream (several tracks already on it). At recording bitrates p4 looks
 * the same and leaves room so the stream doesn't drop frames.
 */
function recordPreset(encoder) {
  const shared = deviceIdOf(streamEncoderId()); // "nvenc:0"
  const mine = encoder === 'auto' || !encoder ? shared : deviceIdOf(encoder);
  return /^nvenc/.test(shared) && mine === shared && (encodeLoad().by[shared] || 0) > 1 ? 'p4' : undefined;
}

ipcMain.handle('record:start', async () => {
  recordingStartedMs = Date.now();
  const ext = settings.recordFormat === 'mkv' ? 'mkv' : 'mp4';
  const name = `Recording ${timestamp()}`;
  const notices = [];
  const recEncoder = encoderFor('record');
  const options = {
    id: 'record',
    container: ext,
    encoder: recEncoder,
    preset: recordPreset(recEncoder),
    codec: settings.recordCodec || 'h264',
    bitrateKbps: settings.bitrateKbps,
    audioBitrateKbps: settings.audioBitrateKbps,
    tracks: settings.recordTracks.length ? settings.recordTracks : [0],
  };
  // With the vertical canvas on, Start Recording records it too (Settings → Vertical), unless
  // it's already being recorded from its own Record button.
  const withVertical = Boolean(lastEngineCollection?.vertical?.enabled) && settings.vertical.recordWithMain !== false && !outputRunning('record-v');
  const verticalOptions = (file, stems) => ({ ...options, id: 'record-v', path: file, vertical: true, ...(stems ? { stems } : {}) });
  if (!settings.editableRecording) {
    const file = path.join(settings.outputDir, `${name}.${ext}`);
    // Long streams in parts (editable recordings stay one file: their timeline points into it).
    options.segmentMinutes = settings.segmentMinutes || 0;
    await startOnEncoder({ ...options, path: file }, notices);
    let verticalFile = null;
    if (withVertical) {
      verticalFile = path.join(settings.outputDir, `${name} (vertical).${ext}`);
      try {
        await startOnEncoder(verticalOptions(verticalFile), notices);
        verticalWithMain = true;
      } catch (err) {
        verticalFile = null;
        trace('vertical recording failed', String(err?.message || err));
      }
    }
    if (settings.replay.isosOnlyWhileRecording) syncReplayIsosSoon();
    return { file, verticalFile, ...(await loadReport(notices)) };
  }
  // Editable: everything in a folder of its own.
  const { EditableRecording } = require('./editable-recording');
  const folder = path.join(settings.outputDir, name);
  const file = path.join(folder, `${name}.${ext}`);
  const verticalFile = withVertical ? path.join(folder, `${name} (vertical).${ext}`) : null;
  const rec = new EditableRecording({
    engine: requireEngine(),
    folder,
    file,
    settings,
    collection: lastEngineCollection,
    audio: lastEngineAudio,
    verticalFile,
    log: (what, details) => trace(what, details),
  });
  const skipped = await rec.start(
    (stems) => startOnEncoder({ ...options, path: file, stems }, notices),
    (stems) => startOnEncoder(verticalOptions(verticalFile, stems), notices),
  );
  verticalWithMain = rec.verticalStarted;
  editable = rec;
  trace('editable recording', { folder, stems: rec.stems.length, sources: rec.isos.length, vertical: rec.verticalStarted });
  if (settings.replay.isosOnlyWhileRecording) syncReplayIsosSoon();
  return { file, verticalFile: rec.verticalStarted ? verticalFile : null, ...(await loadReport(notices)), editable: { folder, stems: rec.stems.length, sources: rec.isos.map((i) => i.name), skipped, vertical: rec.verticalStarted } };
});

/**
 * After a recording starts: how many videos each encoder makes at once now (an Enhanced
 * Broadcasting stream counts every track). One GPU's encoder chip falls behind past about six at
 * 1080p60 and up, and then the stream drops frames too. `busiest` names that encoder; `spare`
 * names another encoder this PC has that sits idle (for Settings → Output → Recording encoder).
 */
async function loadReport(notices = []) {
  const load = encodeLoad();
  const [busiest, count] = Object.entries(load.by).sort((a, b) => b[1] - a[1])[0] || ['', 0];
  let spare = '';
  let spareName = '';
  let busiestName = '';
  try {
    // An idle GPU encoder, by name (0.24): another GPU of any maker, the processor's graphics first.
    const devices = (await listEncoderDevices()).filter((d) => d.codecs.includes('h264'));
    busiestName = devices.find((d) => d.id === busiest)?.name || '';
    const idle = devices.filter((d) => d.id !== busiest && !load.by[d.id]).sort((a, b) => ['amf', 'qsv', 'nvenc'].indexOf(a.kind) - ['amf', 'qsv', 'nvenc'].indexOf(b.kind));
    if (idle[0]) {
      spare = idle[0].id.replace(/:0$/, '');
      spareName = idle[0].name;
    } else if (!devices.length) {
      if (!encoderList && engine) encoderList = await engine.listEncoders();
      const have = new Set((encoderList || []).filter((e) => e.available && e.codec === 'h264').map((e) => e.id));
      const kind = busiest.replace(/:.*/, '');
      spare = ['amf', 'qsv', 'nvenc'].find((id) => id !== kind && have.has(id) && !load.by[id] && !load.by[`${id}:0`]) || '';
    }
  } catch {
    /* no list: no suggestion */
  }
  if (count >= 6) trace('encoders: heavy', { encodes: load.total, by: load.by, spare });
  return { encodes: load.total, busiest: { id: busiest.replace(/:.*/, ''), device: busiest, name: busiestName, count }, spare: spare.replace(/:.*/, ''), spareId: spare, spareName, notices };
}

let replaySyncTimer = null;
function syncReplayIsosSoon() {
  clearTimeout(replaySyncTimer);
  replaySyncTimer = setTimeout(() => syncReplayIsos().catch(() => {}), 500);
}

/** The vertical recording started by Start Recording (stopped with it). */
let verticalWithMain = false;

function outputRunning(id) {
  try {
    return (engine?.getStatus().outputs || []).some((o) => o.id === id && !['stopped', 'error'].includes(o.state));
  } catch {
    return false;
  }
}

/** Finish the editable recording's own files and write its project (before the main file stops). */
async function finishEditable() {
  const rec = editable;
  editable = null;
  if (!rec) return null;
  const names = Object.fromEntries((lastCollection?.scenes || []).map((sc) => [sc.id, sc.name]));
  try {
    await rec.stop(names);
  } catch (err) {
    logCrash('editable recording: project', String(err?.message || err));
  }
  return rec.folder;
}

ipcMain.handle('record:stop', async () => {
  if (!engine) return null;
  const folder = await finishEditable();
  const [file, verticalFile] = await Promise.all([
    engine.stopOutput('record'),
    verticalWithMain ? engine.stopOutput('record-v').catch(() => null) : null,
  ]);
  verticalWithMain = false;
  if (settings.replay.isosOnlyWhileRecording) syncReplayIsosSoon();
  writeCaptionsSrt(typeof file === 'string' ? file : null, recordingStartedMs);
  return folder ? { file, folder, verticalFile } : { file, verticalFile };
});

// --- Twitch Enhanced Broadcasting (0.20) ------------------------------------------------------------
const EB = require('./enhanced-broadcasting');
let gpuCache = null;
/** This PC's GPUs for Twitch: the Windows display-adapter registry keys, else Electron's GPU info. */
async function listGpus() {
  if (gpuCache) return gpuCache;
  let gpus = [];
  if (process.platform === 'win32') {
    try {
      const out = await new Promise((resolve, reject) => {
        require('child_process').execFile('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}', '/s'], { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => (err && !stdout ? reject(err) : resolve(stdout)));
      });
      gpus = EB.parseRegGpus(out);
    } catch {
      gpus = [];
    }
  }
  if (!gpus.length) {
    try {
      const info = await app.getGPUInfo('basic');
      gpus = (info.gpuDevice || []).filter((d) => d.vendorId && d.vendorId !== 0x1414).map((d) => ({ model: d.deviceString || 'GPU', vendor_id: d.vendorId, device_id: d.deviceId, dedicated_video_memory: 0, shared_system_memory: 0, driver_version: d.driverVersion || undefined }));
    } catch {
      gpus = [];
    }
  }
  gpuCache = gpus;
  return gpus;
}

/** Ask Twitch which tracks to send. Throws EnhancedError (with .fallback) when it can't. */
async function enhancedPlan(key, { noDual = false } = {}) {
  const v = lastEngineCollection?.vertical || {};
  const vertical = settings.stream.dualFormat && !noDual ? { width: Number(v.width) || 1080, height: Number(v.height) || 1920 } : null;
  const post = EB.buildPost({
    key,
    version: app.getVersion(),
    canvas: { width: settings.canvasWidth, height: settings.canvasHeight, fps: settings.fps },
    vertical,
    gpus: EB.encodingGpus(await listGpus(), (() => { try { return engine?.getStatus().adapter; } catch { return ''; } })(), settings.encoder),
    maxTracks: settings.stream.maxTracks || null,
    maxKbps: settings.stream.maxKbps || null,
    vodTrack: (settings.vodTrack ?? -1) >= 0 && settings.vodTrack !== settings.streamTrack,
  });
  trace('enhanced broadcasting: asking Twitch', { canvases: post.preferences.canvases.length, gpus: post.capabilities.gpu?.map((g) => g.model) });
  const config = await EB.getConfig(post, (url, o) => require('electron').net.fetch(url, o));
  const plan = EB.planFrom(config, { key, canvas: { fps: settings.fps }, vertical, encoder: settings.encoder, rtmps: /^rtmps:/i.test(streamServer()) });
  trace('enhanced broadcasting: plan', { tracks: plan.tracks, configId: plan.configId, warning: plan.warning ? 'yes' : 'no', limits: { maxTracks: settings.stream.maxTracks || null, maxKbps: settings.stream.maxKbps || null } });
  trace('enhanced broadcasting: tracks', plan.detail);
  return plan;
}

/**
 * The stream's size when it's sent smaller than the canvas, or null for the canvas size.
 * Auto: Twitch and Kick take 1080p at most without Enhanced Broadcasting, so a 1440p or 4K canvas
 * goes out at 1080p (sharper at the same bitrate, and half the encoding work).
 */
function streamSize() {
  const cw = settings.canvasWidth;
  const ch = settings.canvasHeight;
  const pick = settings.streamResolution || 'auto';
  let h = null;
  if (pick === '1080' || pick === '720') h = Number(pick);
  else if (pick === 'auto' && ['twitch', 'kick', 'custom'].includes(settings.stream.service)) h = 1080;
  if (!h || ch <= h) return null;
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  return { width: even((h * cw) / ch), height: h };
}

/**
 * Start the main stream: Enhanced Broadcasting (Twitch) when it's on, else one track.
 * `noDual` / `noEnhanced`: this stream only, without the vertical tracks or without Enhanced
 * Broadcasting (after Twitch kept closing it, see the stream watch below).
 */
async function startMainStream({ noDual = false, noEnhanced = false } = {}) {
  const server = streamServer();
  const key = loadStreamKey();
  if (!server) throw new Error('Set your stream server in Settings → Stream.');
  if (!key && needsKey(server)) throw new Error('Add your stream key in Settings → Stream.');
  const problems = [];
  let enhanced = null;
  if (settings.stream.service === 'twitch' && settings.stream.enhanced && !noEnhanced) {
    try {
      const plan = await enhancedPlan(key, { noDual });
      await requireEngine().startOutput({
        id: 'stream',
        url: plan.url,
        encoder: settings.encoder,
        bitrateKbps: plan.renditions[0].bitrateKbps,
        audioBitrateKbps: plan.audioKbps || settings.audioBitrateKbps,
        tracks: streamTracks(),
        renditions: plan.renditions,
      });
      enhanced = { tracks: plan.tracks, warning: plan.warning, dual: plan.renditions.some((r) => r.canvas === 1) };
    } catch (err) {
      if (err instanceof EB.EnhancedError && err.fallback) {
        trace('enhanced broadcasting: falling back', err.message);
        problems.push(`Enhanced Broadcasting is off for this stream: ${err.message.replace(/\.?$/, '.')} Streaming the usual way`);
      } else {
        throw err;
      }
    }
  }
  if (!enhanced) {
    const size = streamSize();
    await requireEngine().startOutput({
      id: 'stream',
      ...streamTarget(server, key), // RTMP(S), SRT or WHIP (0.24)
      encoder: settings.encoder,
      bitrateKbps: settings.streamBitrateKbps,
      audioBitrateKbps: settings.audioBitrateKbps,
      tracks: streamTracks(),
      // Smaller than the canvas: scaled down on the way out (the recording keeps the full size).
      ...(size ? { renditions: [{ canvas: 0, width: size.width, height: size.height, fps: settings.fps, bitrateKbps: settings.streamBitrateKbps }] } : {}),
    });
    if (size) trace('stream: scaled', `${settings.canvasWidth}x${settings.canvasHeight} → ${size.width}x${size.height}`);
  }
  streamWatch = { started: Date.now(), closes: [], reconnects: 0, liveSince: 0, enhanced: Boolean(enhanced), dual: Boolean(enhanced?.dual), noDual, noEnhanced };
  return { problems, enhanced };
}

ipcMain.handle('stream:start', async () => {
  const { problems, enhanced } = await startMainStream();
  // Multistream: every switched-on destination goes live with the main stream. One that can't
  // start (no key, refused) doesn't stop the others: its error shows in the stats panel.
  for (const d of settings.destinations.filter((x) => x.enabled)) {
    try {
      await startDestination(d);
    } catch (err) {
      problems.push(`${d.name}: ${err.message || err}`);
    }
  }
  if (settings.replay.autoStart && !outputRunning('replay')) startReplay().catch(() => {});
  return { problems, enhanced };
});

/** Stream servers for the services Metrr knows (Kick gives each account its own: paste it). */
const DESTINATION_SERVERS = { twitch: SERVICE_SERVERS.twitch, youtube: SERVICE_SERVERS.youtube };

function cleanDestinations(list) {
  const old = new Map(settings.destinations.map((d) => [d.id, d]));
  return list.slice(0, 8).map((d, i) => {
    const id = /^[a-z0-9]{4,16}$/.test(d.id) ? d.id : Math.random().toString(36).slice(2, 10);
    const prev = old.get(id) || {};
    const service = ['twitch', 'youtube', 'kick', 'custom'].includes(d.service) ? d.service : 'custom';
    let keyEnc = prev.keyEnc || '';
    if (typeof d.key === 'string' && d.key.trim()) keyEnc = seal(d.key.trim());
    if (d.clearKey) keyEnc = '';
    return {
      id,
      name: String(d.name || `Destination ${i + 1}`).slice(0, 40),
      service,
      server: String(d.server || '').trim().slice(0, 500),
      keyEnc,
      bitrateKbps: Math.round(Math.min(50000, Math.max(500, Number(d.bitrateKbps) || 6000))),
      vertical: Boolean(d.vertical),
      enabled: Boolean(d.enabled),
    };
  });
}

async function startDestination(d) {
  const server = (DESTINATION_SERVERS[d.service] || d.server || '').trim();
  const key = unseal(d.keyEnc);
  if (!server) throw new Error('No server set');
  if (!key && needsKey(server)) throw new Error('No stream key set');
  await requireEngine().startOutput({
    id: `stream-${d.id}`,
    ...streamTarget(server, key),
    encoder: settings.encoder,
    bitrateKbps: d.bitrateKbps,
    audioBitrateKbps: settings.audioBitrateKbps,
    tracks: [settings.streamTrack || 0],
    vertical: d.vertical,
  });
}

/** Stop the main stream and every extra destination with it. */
async function stopAllStreams() {
  if (!engine) return null;
  for (const d of settings.destinations) {
    if (outputRunning(`stream-${d.id}`)) await engine.stopOutput(`stream-${d.id}`).catch(() => {});
  }
  return engine.stopOutput('stream');
}

ipcMain.handle('destination:start', async (_e, id) => {
  const d = settings.destinations.find((x) => x.id === id);
  if (!d) throw new Error('No such destination');
  await startDestination(d);
});
ipcMain.handle('destination:stop', (_e, id) => (engine && outputRunning(`stream-${id}`) ? engine.stopOutput(`stream-${id}`) : null));

// --- Live captions (0.23) ----------------------------------------------------------------------------
// Speech from one mixer strip becomes text on this PC: a streaming speech model (sherpa-onnx's
// small English Zipformer, Apache-2.0, about 45 MB) downloaded the first time captions are turned
// on, run by the engine with ONNX Runtime. Captions show in a Captions source, ride in the
// stream's video as closed captions, and are saved as a .srt next to recordings.
const CAPTIONS_MODEL = {
  name: 'sherpa-onnx-streaming-zipformer-en-20M-2023-02-17',
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17.tar.bz2',
  keep: /^(encoder|decoder|joiner)-.*\.int8\.onnx$|^tokens\.txt$|^README\.md$/,
};
const captionsDir = () => path.join(app.getPath('userData'), 'models', 'captions-en');
function captionsModelReady() {
  try {
    const files = fs.readdirSync(captionsDir());
    return files.includes('tokens.txt') && ['encoder', 'decoder', 'joiner'].every((p) => files.some((f) => f.startsWith(p) && f.endsWith('.onnx')));
  } catch {
    return false;
  }
}
let captionsDownload = null;
/** Download and unpack the speech model (once). Progress goes to the window. */
function downloadCaptionsModel() {
  if (captionsModelReady()) return Promise.resolve(captionsDir());
  if (captionsDownload) return captionsDownload;
  const send = (st) => win && !win.isDestroyed() && win.webContents.send('captions:progress', st);
  captionsDownload = (async () => {
    const root = path.join(app.getPath('userData'), 'models');
    fs.mkdirSync(root, { recursive: true });
    const archive = path.join(root, 'captions-download.tar.bz2');
    trace('captions: downloading the model');
    const res = await net.fetch(CAPTIONS_MODEL.url);
    if (!res.ok || !res.body) throw new Error(`Couldn't download the captions model (HTTP ${res.status})`);
    const total = Number(res.headers.get('content-length')) || 0;
    const out = fs.createWriteStream(archive);
    let got = 0;
    let shown = 0;
    for await (const chunk of res.body) {
      out.write(chunk);
      got += chunk.length;
      if (got - shown > 2e6) {
        shown = got;
        send({ state: 'downloading', percent: total ? Math.round((got / total) * 100) : null, mb: Math.round(got / 1e6) });
      }
    }
    await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
    send({ state: 'unpacking' });
    // Windows 10+ and macOS both ship bsdtar, which reads .tar.bz2.
    const tmp = path.join(root, 'captions-unpack');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    const r = require('node:child_process').spawnSync('tar', ['-xjf', archive, '-C', tmp], { windowsHide: true });
    fs.rmSync(archive, { force: true });
    if (r.status !== 0) throw new Error(`Couldn't unpack the captions model (${String(r.stderr || '').trim() || 'tar failed'})`);
    const inner = path.join(tmp, CAPTIONS_MODEL.name);
    const dest = captionsDir();
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    // Only the small (int8) model files are kept.
    for (const f of fs.readdirSync(inner)) if (CAPTIONS_MODEL.keep.test(f)) fs.renameSync(path.join(inner, f), path.join(dest, f));
    fs.rmSync(tmp, { recursive: true, force: true });
    if (!captionsModelReady()) throw new Error('The captions model download was incomplete');
    trace('captions: model ready');
    send({ state: 'ready' });
    return dest;
  })().finally(() => {
    captionsDownload = null;
  });
  captionsDownload.catch((e) => {
    trace('captions: download failed', String(e?.message || e));
    send({ state: 'error', error: String(e?.message || e) });
  });
  return captionsDownload;
}
// ---------------------------------------------------------------------------
// VST3 plugins on mixer strips (0.23)
// ---------------------------------------------------------------------------
// The engine hosts them in a helper process; here we list what's installed, pass through the
// controls, and when a plugin's own window changes its settings, fetch its state and hand it to the
// renderer, which saves it with the strip's filters (collection.audio[].filters.vst[].state).
ipcMain.handle('vst:list', () => {
  const extra = (settings.vstFolders || []).filter((d) => typeof d === 'string' && d);
  return requireEngine().listVstPlugins(extra);
});
ipcMain.handle('vst:status', () => (engine ? engine.vstStatus() : []));
ipcMain.handle('vst:open', (_e, id) => requireEngine().vstOpenEditor(String(id)));
ipcMain.handle('vst:params', (_e, id) => requireEngine().vstParams(String(id)));
ipcMain.handle('vst:set-param', (_e, id, param, value) => requireEngine().vstSetParam(String(id), Number(param) >>> 0, Math.min(1, Math.max(0, Number(value) || 0))));
ipcMain.handle('vst:state', (_e, id) => requireEngine().vstState(String(id)));
ipcMain.handle('vst:add-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Add a VST3 folder', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  settings.vstFolders = [...new Set([...(settings.vstFolders || []), r.filePaths[0]])].slice(0, 20);
  writeJson('settings.json', settings);
  return r.filePaths[0];
});

let vstPoll = null;
function startVstPoll() {
  if (vstPoll || !engine) return;
  vstPoll = setInterval(async () => {
    let list;
    try {
      list = engine.vstStatus();
    } catch {
      return;
    }
    if (win && !win.isDestroyed()) win.webContents.send('vst:status', list);
    for (const s of list.filter((x) => x.dirty && x.ready)) {
      try {
        const state = await engine.vstState(s.id);
        if (win && !win.isDestroyed()) win.webContents.send('vst:state', { id: s.id, state });
      } catch {
        /* closed meanwhile */
      }
    }
  }, 1000);
}
app.whenReady().then(startVstPoll);

ipcMain.handle('captions:status', () => ({ ready: captionsModelReady(), downloading: Boolean(captionsDownload) }));
ipcMain.handle('captions:download', () => downloadCaptionsModel().then(() => true));

/** The strip captions listen to: the one chosen, else the first microphone. */
function captionsStrip() {
  const strips = lastEngineAudio?.sources || [];
  const set = settings.captions.strip;
  if (set && strips.some((a) => a.id === set)) return set;
  return strips.find((a) => a.kind === 'input' && /mic|microphone/i.test(`${a.name} ${a.device}`))?.id || strips.find((a) => a.kind === 'input')?.id || '';
}

let captionsTimer = null;
let captionsApplied = '';
function applyCaptionsSoon() {
  clearTimeout(captionsTimer);
  captionsTimer = setTimeout(applyCaptions, 300);
}
function applyCaptions() {
  if (!engine?.setCaptions) return;
  const c = settings.captions;
  const on = Boolean(c.enabled) && captionsModelReady();
  const opts = {
    on,
    strip: on ? captionsStrip() : '',
    modelDir: on ? captionsDir() : '',
    toStream: c.toStream !== false,
    hidden: String(c.hidden || '').split(',').map((w) => w.trim()).filter(Boolean),
  };
  const key = JSON.stringify(opts);
  if (key === captionsApplied) return;
  captionsApplied = key;
  if (on && !opts.strip) trace('captions: no microphone strip to listen to');
  engine.setCaptions(opts);
  trace('captions', { on, strip: opts.strip ? (lastEngineAudio?.sources || []).find((a) => a.id === opts.strip)?.name : '' });
}
// Problems (model, runtime) once, in the window.
let captionsErrorShown = '';
setInterval(() => {
  if (!engine?.captionsState || !settings?.captions?.enabled) return;
  try {
    const st = engine.captionsState(2);
    if (st.error && st.error !== captionsErrorShown) {
      captionsErrorShown = st.error;
      trace('captions: error', st.error);
      win?.webContents.send('captions:error', st.error);
    }
  } catch {
    /* engine busy */
  }
}, 3000).unref?.();

/** A recording's captions as a .srt next to it (from `startMs`, ms since 1970). */
function writeCaptionsSrt(file, startMs) {
  if (!engine?.captionLines || !settings.captions?.enabled || !settings.captions.srt || !file || !startMs) return null;
  try {
    const lines = engine.captionLines(startMs).filter((l) => l.text.trim());
    if (!lines.length) return null;
    const ts = (ms) => {
      const t = Math.max(0, Math.round(ms));
      const pad = (n, w = 2) => String(n).padStart(w, '0');
      return `${pad(Math.floor(t / 3600000))}:${pad(Math.floor(t / 60000) % 60)}:${pad(Math.floor(t / 1000) % 60)},${pad(t % 1000, 3)}`;
    };
    const body = lines.map((l, i) => `${i + 1}\n${ts(l.startMs - startMs)} --> ${ts(Math.max(l.endMs, l.startMs + 800) - startMs)}\n${l.text}\n`).join('\n');
    const srt = file.replace(/\.[^.\\/]+$/, '') + '.srt';
    fs.writeFileSync(srt, body);
    trace('captions: saved', path.basename(srt));
    return srt;
  } catch (err) {
    trace('captions: .srt failed', String(err?.message || err));
    return null;
  }
}
let recordingStartedMs = 0;

// --- Replay buffer and Save Clip (0.18, 0.23) ------------------------------------------------------
// The buffer keeps the last N seconds on disk. With Editable recording on, each mixer strip goes on
// its own track, and every source ticked "Record on its own" gets a buffer of its own
// ("replay-iso:N", at most 1080p) so a clip is as editable as a recording.
const { Clips, ClipHistory, writeSuite } = require('./clips');
const clipHistory = new ClipHistory(null);
let replayStems = [];
let replayTracks = [0];
/** Separate sources in the buffer now: [{ outputId, id, key, name, type, source, audio }]. */
let replayIsos = [];
/** The stream guard stopped the separate sources to make room for the stream (0.24). */
let replayIsosHeld = false;

function clipsFolder() {
  return settings.clipsFolder || path.join(app.getPath('videos'), 'Metrr Studio', 'Clips');
}

let suiteTimer = null;
/** Tell Metrr Cut where clips go (suite.json, shared by the Metrr apps). */
function writeSuiteSoon() {
  clearTimeout(suiteTimer);
  suiteTimer = setTimeout(() => {
    try {
      writeSuite(app.getPath('appData'), { clipsFolder: clipsFolder(), remotePort: settings.remote?.port || 4466, studioVersion: pkg.version });
    } catch (err) {
      trace('suite.json', String(err?.message || err));
    }
  }, 300);
}

async function startReplay() {
  replayIsosHeld = false;
  streamGuard.reset();
  const editableOn = Boolean(settings.editableRecording);
  replayStems = editableOn ? require('./editable-recording').EditableRecording.stemsFrom(lastEngineAudio, lastEngineCollection) : [];
  replayTracks = [settings.recordTracks?.[0] ?? 0];
  await requireEngine().startOutput({
    id: 'replay',
    replaySeconds: settings.replay.seconds,
    encoder: encoderFor('record'),
    codec: settings.recordCodec || 'h264',
    bitrateKbps: settings.replay.quality === 'stream' ? settings.streamBitrateKbps : settings.bitrateKbps,
    audioBitrateKbps: settings.audioBitrateKbps,
    tracks: replayTracks,
    ...(replayStems.length ? { stems: replayStems } : {}),
  });
  await syncReplayIsos();
}

/** Start / stop the separate sources' buffers to match the scenes and settings. */
let replaySyncing = Promise.resolve();
function syncReplayIsos() {
  replaySyncing = replaySyncing.then(async () => {
    if (!engine) return;
    const running = outputRunning('replay');
    const wanted =
      running && !replayIsosHeld && settings.editableRecording && (!settings.replay.isosOnlyWhileRecording || outputRunning('record'))
        ? require('./editable-recording').EditableRecording.isosFrom(lastEngineCollection).slice(0, 6)
        : [];
    const sig = (i) => `${i.key}|${i.audio?.id || ''}`;
    const want = new Map(wanted.map((i) => [sig(i), i]));
    // Stop the ones no longer wanted.
    for (const r of replayIsos.filter((x) => !want.has(sig(x)))) await engine.stopOutput(r.outputId).catch(() => {});
    replayIsos = replayIsos.filter((x) => want.has(sig(x)));
    const have = new Set(replayIsos.map(sig));
    const ids = new Set(replayIsos.map((x) => x.outputId));
    for (const iso of wanted.filter((i) => !have.has(sig(i)))) {
      let n = 0;
      while (ids.has(`replay-iso:${n}`)) n++;
      const outputId = `replay-iso:${n}`;
      try {
        await engine.startOutput({
          id: outputId,
          replaySeconds: settings.replay.seconds,
          encoder: settings.isoEncoder || encoderFor('record'),
          bitrateKbps: settings.bitrateKbps,
          source: JSON.stringify(iso.source),
          ...(iso.audio ? { audioStrip: iso.audio.id, audioStripName: iso.audio.name || iso.name } : {}),
        });
        ids.add(outputId);
        replayIsos.push({ ...iso, outputId });
      } catch (err) {
        trace('replay buffer: separate source', { name: iso.name, error: String(err?.message || err) });
      }
    }
  });
  return replaySyncing;
}

async function stopReplay() {
  if (!engine) return null;
  const isos = replayIsos;
  replayIsos = [];
  await Promise.all(isos.map((r) => engine.stopOutput(r.outputId).catch(() => null)));
  return outputRunning('replay') ? engine.stopOutput('replay') : null;
}

/** Twitch's side of Save Clip: a stream marker, and a Twitch clip. */
const twitchClips = {
  async marker(description) {
    const tok = streamInfo.loadToken();
    if (!tok || tok.platform !== 'twitch') throw new Error('Not signed in to Twitch');
    return streamInfo.call(async (t) => {
      const r = await streamInfo.twitchApi(t, 'POST', '/streams/markers', { user_id: t.userId, description: String(description).slice(0, 140) });
      return r?.data?.[0]?.id || null;
    });
  },
  async clip() {
    const tok = streamInfo.loadToken();
    if (!tok || tok.platform !== 'twitch') throw new Error('Not signed in to Twitch');
    if (Array.isArray(tok.scopes) && !tok.scopes.includes('clips:edit')) throw new Error('Sign in to Twitch again (Settings → Channel) to let Metrr make Twitch clips');
    return streamInfo.call(async (t) => {
      const r = await streamInfo.twitchApi(t, 'POST', `/clips?broadcaster_id=${encodeURIComponent(t.userId)}`);
      const id = r?.data?.[0]?.id;
      return id ? `https://clips.twitch.tv/${id}` : null;
    });
  },
};

const clips = new Clips({
  engine: () => (engine && outputRunning('replay') ? engine : null),
  settings: () => settings,
  folder: clipsFolder,
  history: clipHistory,
  replays: () => (outputRunning('replay') ? { program: { id: 'replay', stems: replayStems, tracks: replayTracks }, isos: replayIsos.filter((r) => outputRunning(r.outputId)) } : null),
  sceneNames: () => Object.fromEntries((lastCollection?.scenes || []).map((sc) => [sc.id, sc.name])),
  twitch: twitchClips,
  log: (what, details) => trace(what, details),
  onSaved: (clip, source) => {
    remote?.event({ op: 'clip', clip });
    if (win && !win.isDestroyed()) win.webContents.send('clip:saved', { ...clip, source });
  },
});

/** Save Clip with the settings' defaults for anything not given. */
function saveClip(opts = {}) {
  const r = settings.replay;
  return clips.save({
    seconds: Number.isFinite(opts.seconds) ? opts.seconds : r.clipSeconds,
    after: Number.isFinite(opts.after) ? opts.after : r.clipAfter,
    label: typeof opts.label === 'string' ? opts.label : '',
    twitchMarker: typeof opts.twitchMarker === 'boolean' ? opts.twitchMarker : r.twitchMarker,
    twitchClip: typeof opts.twitchClip === 'boolean' ? opts.twitchClip : r.twitchClip,
    source: ['deck', 'hotkey', 'app', 'api'].includes(opts.source) ? opts.source : 'app',
  });
}
ipcMain.handle('clip:save', (_e, opts) => saveClip(opts && typeof opts === 'object' ? opts : {}));
ipcMain.handle('clip:folder', () => clipsFolder());
ipcMain.handle('clip:choose-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Where should clips go?', defaultPath: clipsFolder(), properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  settings.clipsFolder = r.filePaths[0];
  writeJson('settings.json', settings);
  writeSuiteSoon();
  return settings.clipsFolder;
});
ipcMain.handle('clip:show-folder', () => {
  const dir = clipsFolder();
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
});
ipcMain.handle('replay:start', () => startReplay());

// --- Stream watch (0.22.1) -----------------------------------------------------------------------------
// Every time the main stream's connection closes, the log gets why (the server's error), how long
// it had been up, and each track's bitrate. And when Twitch keeps hanging up on an Enhanced
// Broadcasting stream right after it connects (3 times in 2 minutes), the stream goes on without
// the vertical tracks, then without Enhanced Broadcasting, rather than reconnecting forever.
let streamWatch = null;
let streamFallingBack = false;
const CLOSED_BY_SERVER = /End of file|Write failed|Broken pipe|Connection reset|refused|I\/O error|Error number -10054|-32/i;
function toWindow(ch, data) {
  if (win && !win.isDestroyed()) win.webContents.send(ch, data);
}
setInterval(async () => {
  const w = streamWatch;
  if (!engine || !w || streamFallingBack) return;
  let o;
  try {
    o = (engine.getStatus().outputs || []).find((x) => x.id === 'stream');
  } catch {
    return;
  }
  if (!o || ['stopped', 'error'].includes(o.state)) {
    streamWatch = null;
    return;
  }
  const now = Date.now();
  if (o.state === 'live' && !w.liveSince) w.liveSince = now;
  if (o.reconnects > w.reconnects) {
    w.reconnects = o.reconnects;
    const liveFor = w.liveSince ? Math.round((now - w.liveSince) / 1000) : 0;
    w.liveSince = 0;
    trace('stream: connection closed', { error: o.error || '', reconnects: o.reconnects, upSeconds: liveFor, trackKbps: (o.trackKbps || []).map((k) => Math.round(k)) });
    if (CLOSED_BY_SERVER.test(o.error || '') && liveFor < 30) w.closes.push(now);
  }
  w.closes = w.closes.filter((t) => now - t < 120000);
  if (w.closes.length < 3 || !w.enhanced) return;

  const next = w.dual ? { noDual: true, noEnhanced: false } : { noDual: true, noEnhanced: true };
  const message = w.dual
    ? 'Twitch kept closing the stream with Dual Format on, so it’s going out without the vertical version for now. Dual Format stays on in Settings for next time; the log has Twitch’s reason.'
    : 'Twitch kept closing the Enhanced Broadcasting stream, so it’s going out as a normal stream for now. The log has Twitch’s reason.';
  trace('stream: falling back', { ...next, error: o.error || '' });
  streamFallingBack = true;
  toWindow('stream:restarting', { message });
  try {
    await engine.stopOutput('stream').catch(() => {});
    const r = await startMainStream(next);
    toWindow('stream:restarted', { message, enhanced: r.enhanced, problems: r.problems });
  } catch (err) {
    trace('stream: fallback failed', String(err?.message || err));
    toWindow('stream:restarted', { message: `${message} Starting it again didn’t work: ${err?.message || err}`, failed: true });
  } finally {
    streamFallingBack = false;
  }
}, 2000).unref?.();

// --- Output health in the log (0.20.1) ---------------------------------------------------------------
// Once a minute while anything is live or recording: each output's encoder, frames, drops and
// bitrate, and how the renderer keeps up. Enough to tell an overloaded encoder from a slow network
// after the fact.
let healthSeen = {};
setInterval(() => {
  if (!engine) return;
  let st;
  try {
    st = engine.getStatus();
  } catch {
    return;
  }
  const live = (st.outputs || []).filter((o) => !['stopped', 'error'].includes(o.state));
  if (!live.length) {
    healthSeen = {};
    return;
  }
  const outs = live.map((o) => {
    let before = healthSeen[o.id] || { frames: 0, dropped: 0 };
    if (o.frames < before.frames || o.dropped < before.dropped) before = { frames: 0, dropped: 0 }; // restarted
    healthSeen[o.id] = { frames: o.frames, dropped: o.dropped };
    const tracks = (o.trackKbps || []).length > 1 ? ` (tracks ${o.trackKbps.map((k) => Math.round(k)).join(' / ')})` : '';
    const err = o.state === 'reconnecting' && o.error ? ` · ${o.error}` : '';
    return `${o.id} [${o.encoder}] ${o.state} · ${Math.round(o.kbps)} kbps${tracks} · +${o.frames - before.frames} frames, +${o.dropped - before.dropped} dropped (total ${o.dropped})${err}`;
  });
  const enc = encoderLoadNow.filter((d) => d.percent || d.outputs.length).map((d) => `${d.name} encode ${d.percent}%`);
  trace('health', `render ${(st.renderFps || 0).toFixed(1)}/${st.fps} fps, ${(st.frameMs || 0).toFixed(1)} ms, lagged ${st.laggedFrames || 0} · ${outs.join(' | ')}${enc.length ? ` · ${enc.join(', ')}` : ''}`);
}, 60000).unref?.();

// --- Virtual camera (0.20, Windows 11) --------------------------------------------------------------
const VCAM_DLL = () => path.join(path.dirname(enginePath || path.join(__dirname, '..', 'engine', 'engine.node')), 'metrr_vcam.dll');
ipcMain.handle('virtualcam:start', async () => {
  if (process.platform !== 'win32') throw new Error('The virtual camera is only on Windows 11 for now.');
  await requireEngine().startOutput({ id: 'virtualcam', encoder: 'auto', bitrateKbps: 1000, tracks: [] });
  trace('virtual camera: started');
  return true;
});
ipcMain.handle('virtualcam:stop', () => (engine ? engine.stopOutput('virtualcam') : null));
/** Register the camera DLL (dev builds; the installer does this). Windows asks for admin. */
ipcMain.handle('virtualcam:install', async () => {
  if (process.platform !== 'win32') throw new Error('Windows only.');
  const dll = VCAM_DLL();
  if (!fs.existsSync(dll)) throw new Error('metrr_vcam.dll isn\'t next to the engine. Build the engine again (npm run build:engine).');
  const arg = `'/s','"${dll.replace(/'/g, "''")}"'`;
  await new Promise((resolve, reject) => {
    require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p = Start-Process -FilePath regsvr32.exe -ArgumentList ${arg} -Verb RunAs -Wait -PassThru; exit $p.ExitCode`], { windowsHide: true }, (err) => (err ? reject(new Error(err.code === 1223 || /cancel/i.test(String(err.message)) ? 'Cancelled.' : `regsvr32 failed (${err.code ?? err.message}).`)) : resolve()));
  });
  trace('virtual camera: registered', dll);
  // Windows' camera service can't read files inside a user folder.
  return { dll, userFolder: /\\Users\\/i.test(dll) };
});

ipcMain.handle('replay:stop', () => stopReplay());
// Save Replay (the button, hotkey, the "replay" remote op and the Save Replay deck key) is Save
// Clip with the settings' defaults now, so nobody's deck breaks.
ipcMain.handle('replay:save', async (_e, source) => {
  if (!outputRunning('replay')) throw new Error('Start the replay buffer first.');
  const clip = await saveClip({ source: ['deck', 'hotkey', 'app', 'api'].includes(source) ? source : 'app' });
  const file = path.join(clip.folder, `${path.basename(clip.folder)}.mp4`);
  const cutline = settings.replay.openInCutline ? openInCutline(file) : null;
  return { file, folder: clip.folder, cutline, twitch: clip.twitch, notes: clip.notes };
});

/** Cutline's program: the one set in Settings, or where its installer puts it. */
function cutlineExe() {
  let set = settings.replay.cutlinePath;
  // A picked Cutline.app means the program inside it.
  if (set && process.platform === 'darwin' && set.endsWith('.app')) set = path.join(set, 'Contents', 'MacOS', path.basename(set, '.app'));
  const guesses = [
    set,
    // Metrr Cut (Cutline's new name), then Cutline.
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Metrr Cut', 'Metrr Cut.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Metrr Cut', 'Metrr Cut.exe'),
    process.platform === 'darwin' && '/Applications/Metrr Cut.app/Contents/MacOS/Metrr Cut',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Cutline', 'Cutline.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Cutline', 'Cutline.exe'),
    process.platform === 'darwin' && '/Applications/Cutline.app/Contents/MacOS/Cutline',
    process.platform === 'darwin' && path.join(os.homedir(), 'Applications', 'Cutline.app', 'Contents', 'MacOS', 'Cutline'),
  ].filter(Boolean);
  return guesses.find((p) => fs.existsSync(p)) || null;
}
function openInCutline(file) {
  const exe = cutlineExe();
  if (!exe) return 'Metrr Cut wasn\u2019t found. Set where it is in Settings \u2192 Output.';
  try {
    require('node:child_process').spawn(exe, [file], { detached: true, stdio: 'ignore' }).unref();
    return 'opened';
  } catch (err) {
    return `Couldn\u2019t open Metrr Cut: ${err.message}`;
  }
}
ipcMain.handle('replay:open-cutline', (_e, file) => openInCutline(String(file)));

/** The stream's audio: the live mix, plus Twitch's VOD track when it's on (sent as a second
 *  audio track, the Enhanced RTMP multitrack layout Twitch and OBS 30.2+ use). */
function streamTracks() {
  const live = settings.streamTrack || 0;
  const vod = Number.isInteger(settings.vodTrack) ? settings.vodTrack : -1;
  const twitch = (settings.stream?.service || 'twitch') === 'twitch';
  return twitch && vod >= 0 && vod !== live ? [live, vod] : [live];
}

ipcMain.handle('stream:stop', () => stopAllStreams());

// --- Vertical canvas (Shorts / TikTok): its own stream and recording -------------------------
const VERTICAL_SERVERS = { youtube: 'rtmp://a.rtmp.youtube.com/live2' };

ipcMain.handle('vstream:start', async () => {
  const v = settings.vertical;
  const server = VERTICAL_SERVERS[v.service] || v.server.trim();
  const key = unseal(v.keyEnc);
  if (!server) throw new Error('Set the vertical stream server in Settings → Vertical.');
  if (!key && needsKey(server)) throw new Error('Add the vertical stream key in Settings → Vertical.');
  await requireEngine().startOutput({
    id: 'stream-v',
    ...streamTarget(server, key),
    encoder: settings.encoder,
    bitrateKbps: v.bitrateKbps || 6000,
    audioBitrateKbps: settings.audioBitrateKbps,
    tracks: [settings.streamTrack || 0],
    vertical: true,
  });
});
ipcMain.handle('vstream:stop', () => (engine ? engine.stopOutput('stream-v') : null));

ipcMain.handle('vrecord:start', async () => {
  const ext = settings.recordFormat === 'mkv' ? 'mkv' : 'mp4';
  const file = path.join(settings.outputDir, `Recording ${timestamp()} (vertical).${ext}`);
  await requireEngine().startOutput({
    id: 'record-v',
    path: file,
    container: ext,
    encoder: encoderFor('record'),
    codec: settings.recordCodec || 'h264',
    segmentMinutes: settings.segmentMinutes || 0,
    bitrateKbps: settings.bitrateKbps,
    audioBitrateKbps: settings.audioBitrateKbps,
    tracks: settings.recordTracks.length ? settings.recordTracks : [0],
    vertical: true,
  });
  return { file };
});
ipcMain.handle('vrecord:stop', () => (engine ? engine.stopOutput('record-v') : null));

ipcMain.handle('shader:check', (_e, code) => (engine?.checkShader ? engine.checkShader(String(code || '')) : null));

// Live bitrate change: applied to the running stream immediately and remembered for next time.
ipcMain.handle('stream:set-bitrate', (_e, kbps) => {
  const v = Math.round(Math.min(50000, Math.max(500, Number(kbps) || 0)));
  settings.streamBitrateKbps = v;
  writeJson('settings.json', settings);
  if (engine && gpu) {
    try {
      engine.setOutputBitrate('stream', v);
    } catch {
      // not streaming: just saved for next time
    }
  }
  return v;
});

ipcMain.handle('screenshot:save', () => {
  const file = path.join(settings.outputDir, `Screenshot ${timestamp()}.png`);
  return requireEngine().saveScreenshot(file);
});

// ---- Strata Link (graphics sent from Strata, kept up to date) ----
ipcMain.handle('strata:list', () => strataLink.listLinks());
ipcMain.handle('strata:prepare', (_e, id) => strataLink.prepare(id));
ipcMain.handle('strata:edit', async (_e, id) => {
  const f = await strataLink.strataFileFor(id);
  return f ? (await shell.openPath(f)) === '' : false;
});

ipcMain.handle('dialog:image', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose an image',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }],
  });
  return result.canceled ? null : result.filePaths[0];
});

// File pickers for the Phase 1d sources. `kind` picks the filters; `multi` allows several.
const FILE_KINDS = {
  lut: { title: 'Choose a LUT', name: '3D LUT (.cube)', extensions: ['cube'] },
  image: { title: 'Choose images', name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] },
  media: { title: 'Choose video or audio files', name: 'Media', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'flv', 'm4v', 'gif', 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac'] },
  stinger: { title: 'Choose a stinger video', name: 'Video', extensions: ['webm', 'mov', 'mp4', 'mkv', 'avi'] },
  html: { title: 'Choose a local web page', name: 'Web page', extensions: ['html', 'htm'] },
  text: { title: 'Choose a text file', name: 'Text', extensions: ['txt'] },
  sound: { title: 'Choose sounds for the soundboard', name: 'Sounds', extensions: ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus', 'webm'] },
  recording: { title: 'Choose recordings to turn into MP4', name: 'MKV recordings', extensions: ['mkv'] },
  cutline: process.platform === 'darwin' ? { title: 'Find Cutline', name: 'Cutline', extensions: ['app'] } : { title: 'Find Cutline.exe', name: 'Cutline', extensions: ['exe'] },
  alertImage: { title: 'Choose an image, GIF or video for the alert', name: 'Images and videos', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'webm', 'mp4'] },
};
ipcMain.handle('dialog:open', async (_e, kind, multi) => {
  const k = FILE_KINDS[kind];
  if (!k) return [];
  const result = await dialog.showOpenDialog(win, {
    title: k.title,
    ...(kind === 'recording' ? { defaultPath: settings.outputDir } : {}),
    properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: [{ name: k.name, extensions: k.extensions }, { name: 'All files', extensions: ['*'] }],
  });
  return result.canceled ? [] : result.filePaths;
});

// --- Recordings: open the folder, MKV → MP4 -----------------------------------------------------

ipcMain.handle('recordings:open', async () => {
  fs.mkdirSync(settings.outputDir, { recursive: true });
  const err = await shell.openPath(settings.outputDir);
  if (err) throw new Error(err);
});

/** Copy MKV recordings into MP4 files next to them (no re-encoding; the MKV is kept). */
ipcMain.handle('recordings:remux', async (event, files) => {
  const list = (Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && /\.mkv$/i.test(f)).slice(0, 50);
  const results = [];
  for (const [i, input] of list.entries()) {
    let output = input.replace(/\.mkv$/i, '.mp4');
    for (let n = 2; fs.existsSync(output); n++) output = input.replace(/\.mkv$/i, ` (${n}).mp4`);
    event.sender.send('recordings:remux-progress', { index: i, total: list.length, file: input });
    try {
      const r = await requireEngine().remux(input, output);
      results.push({ input, output, ok: true, seconds: r.seconds });
    } catch (err) {
      fs.rmSync(`${output}.part`, { force: true });
      results.push({ input, ok: false, error: String(err?.message || err) });
    }
  }
  trace('remux', results.map((r) => ({ ok: r.ok, error: r.error })));
  return results;
});

// --- Stats panel: what the whole app is using ------------------------------------------------

let lastCpu = null;
ipcMain.handle('app:metrics', async () => {
  // CPU: every Metrr process (window, GPU, helpers), as a share of the whole PC.
  const metrics = app.getAppMetrics();
  const cpu = metrics.reduce((sum, m) => sum + (m.cpu?.percentCPUUsage || 0), 0);
  const memoryMB = metrics.reduce((sum, m) => sum + (m.memory?.workingSetSize || 0), 0) / 1024;
  let diskFreeGB = null;
  try {
    const st = await fs.promises.statfs(settings.outputDir);
    diskFreeGB = (st.bavail * st.bsize) / 1024 ** 3;
  } catch {
    /* folder missing or not supported */
  }
  lastCpu = cpu;
  return { cpu, memoryMB, diskFreeGB, outputDir: settings.outputDir, cores: require('node:os').cpus().length };
});

ipcMain.handle('windows:list', async () => {
  try {
    return engine ? await engine.listWindows() : [];
  } catch {
    return [];
  }
});

let fontCache = null;
ipcMain.handle('fonts:list', () => {
  if (!fontCache && engine) {
    try {
      fontCache = engine.listFonts();
    } catch {
      fontCache = [];
    }
  }
  return fontCache || [];
});

ipcMain.handle('output:choose', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose where recordings and screenshots are saved',
    defaultPath: settings.outputDir,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (!result.canceled && result.filePaths[0]) {
    settings.outputDir = result.filePaths[0];
    writeJson('settings.json', settings);
  }
  return settings.outputDir;
});

ipcMain.handle('output:open', () => shell.openPath(settings.outputDir));
ipcMain.handle('output:reveal', (_e, file) => {
  if (typeof file === 'string' && file) shell.showItemInFolder(file);
});

// ---------------------------------------------------------------------------
// Updates (GitHub releases first, then the resrge.com mirror; installed builds only)
// ---------------------------------------------------------------------------

const pkg = require('../package.json');
const { Updater } = require('./updater');
const { isNewer } = require('./version');

const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;
const updater = new Updater({ ...(pkg.updates || {}), version: pkg.version, build: pkg.buildStamp || '' });
updater.on('state', (st) => {
  if (win && !win.isDestroyed()) win.webContents.send('update:state', st);
});

/** True while recording or live: never restart for an update then. */
function outputsBusy() {
  if (!engine || !gpu) return false;
  try {
    const outputs = engine.getStatus().outputs || [];
    return outputs.some((o) => !['stopped', 'error'].includes(o.state));
  } catch {
    return false;
  }
}

ipcMain.handle('app:about', () => ({
  version: pkg.version,
  build: pkg.buildStamp || '',
  packaged: app.isPackaged,
  electron: process.versions.electron,
  engine: engine ? engine.engineVersion() : null,
}));
ipcMain.handle('app:open-site', () => shell.openExternal('https://metrrstudio.com'));
ipcMain.handle('update:state', () => updater.state);
ipcMain.handle('update:check', () => updater.check().catch((err) => ({ status: 'error', error: err.message })));
const updateMarker = path.join(app.getPath('userData'), 'update-pending.json');

ipcMain.handle('update:install', async () => {
  if (outputsBusy()) return { ok: false, reason: 'Stop streaming and recording first, then restart to update.' };
  if (updater.state.status !== 'ready') return { ok: false, reason: 'The update isn’t ready yet.' };
  if (!(await updater.installAndRestart(updateMarker))) return { ok: false, reason: updater.state.error || 'Couldn’t start the installer.' };
  // Quit normally so the engine finishes cleanly; the installer waits for that, installs, and
  // reopens Metrr.
  setTimeout(() => app.quit(), 300);
  return { ok: true };
});

/** After an update attempt: did it go in? (Shown once, on the next start.) */
ipcMain.handle('update:result', async () => {
  let marker;
  try {
    marker = JSON.parse(await fs.promises.readFile(updateMarker, 'utf8'));
  } catch {
    return null;
  }
  await fs.promises.rm(updateMarker, { force: true }).catch(() => {});
  if (!marker?.to) return null;
  if (!isNewer({ version: marker.to, build: marker.toBuild || '' }, { version: pkg.version, build: pkg.buildStamp || '' })) return { ok: true, version: pkg.version };
  // Still on the old version: say why, from the installer's own log.
  let detail = '';
  try {
    const lines = (await fs.promises.readFile(marker.log, 'utf8')).split(/\r?\n/).filter(Boolean);
    detail = lines.filter((l) => /error|abort|cancel|fail|denied/i.test(l)).slice(-3).join(' ') || lines.slice(-2).join(' ');
  } catch {
    detail = 'The installer didn’t run (the admin prompt may have been cancelled).';
  }
  return { ok: false, version: marker.to, detail: detail.slice(0, 400), log: marker.log };
});

function scheduleUpdateChecks() {
  if (!app.isPackaged) return; // no update checks while developing
  setTimeout(() => updater.check().catch(() => {}), 10_000);
  setInterval(() => updater.check().catch(() => {}), UPDATE_EVERY_MS);
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

if (process.platform === 'win32') app.setAppUserModelId('com.resrge.metrrstudio');

// macOS: the menu bar. Edit is what makes Cmd+C / Cmd+V / Cmd+Z work in text fields; there's no
// View menu, so Cmd+R can't reload the studio in the middle of a stream. Quitting goes through
// the same orderly shutdown as the window's X (before-quit below).
if (process.platform === 'darwin') {
  app.whenReady().then(() => {
    // In a text box: the normal edit command. Anywhere else: the studio's own shortcut (undo the
    // scene change, copy the selected item…), sent to the page as that key.
    const edit = (label, accelerator, command, key, shift = false) => ({
      label,
      accelerator,
      click: async () => {
        const wc = BrowserWindow.getFocusedWindow()?.webContents;
        if (!wc) return;
        let typing = true;
        try {
          typing = await wc.executeJavaScript(`Boolean(document.activeElement?.closest?.('input, textarea, select, [contenteditable="true"]'))`);
        } catch {
          /* a page that can't answer: treat it as text */
        }
        if (typing || !key) wc[command]();
        else wc.send('menu:key', { key, shift });
      },
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },
      {
        label: 'Edit',
        submenu: [
          edit('Undo', 'CmdOrCtrl+Z', 'undo', 'z'),
          edit('Redo', 'Shift+CmdOrCtrl+Z', 'redo', 'z', true),
          { type: 'separator' },
          edit('Cut', 'CmdOrCtrl+X', 'cut', null),
          edit('Copy', 'CmdOrCtrl+C', 'copy', 'c'),
          edit('Paste', 'CmdOrCtrl+V', 'paste', 'v'),
          edit('Select All', 'CmdOrCtrl+A', 'selectAll', null),
        ],
      },
      { role: 'windowMenu' },
      { role: 'help', submenu: [{ label: 'metrrstudio.com', click: () => shell.openExternal('https://metrrstudio.com') }] },
    ]));
  });
}

app.whenReady().then(async () => {
  if (engineLoadError) logCrash('engine-load', { error: engineLoadError, path: enginePath });
  if (secondary) return;
  migrateFromOldName();
  const saved = readJson('settings.json', {});
  settings = {
    ...defaultSettings(),
    ...saved,
    stream: { ...defaultSettings().stream, ...(saved.stream || {}) },
    remote: { ...defaultSettings().remote, ...(saved.remote || {}) },
    vertical: { ...defaultSettings().vertical, ...(saved.vertical || {}) },
    streamInfo: { ...defaultSettings().streamInfo, ...(saved.streamInfo || {}) },
    features: saved.features && typeof saved.features === 'object' ? saved.features : {},
    replay: { ...defaultSettings().replay, ...(saved.replay || {}) },
    captions: { ...defaultSettings().captions, ...(saved.captions || {}) },
    vstFolders: Array.isArray(saved.vstFolders) ? saved.vstFolders.filter((d) => typeof d === 'string').slice(0, 20) : [],
    profiles: Array.isArray(saved.profiles) && saved.profiles.length ? saved.profiles : defaultSettings().profiles,
    // People who already used Metrr before the wizard existed don't get it pushed on them.
    setupDone: saved.setupDone ?? Boolean(saved.stream),
    destinations: Array.isArray(saved.destinations) ? saved.destinations : [],
  };
  await startEngine();
  createWindow();
  community.start();
  strataLink.start({ appData: app.getPath('appData'), userData: app.getPath('userData'), notify: (list) => win?.webContents.send('strata:links', list) });
  startRemote();
  writeSuiteSoon();
  applyCaptionsSoon();
  scheduleUpdateChecks();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// ---------------------------------------------------------------------------
// Exit: one orderly shutdown, whatever starts it (the X, File → Exit, Ctrl+Q, an update).
// Every step has a time limit; if something hangs, Metrr notes which step in app.log and ends
// itself and its helpers anyway, so no Metrr process is ever left running.
// ---------------------------------------------------------------------------

let shuttingDown = false;
let exitConfirmed = false;
const SHUTDOWN_LIMIT_MS = 10_000;

/** What's live right now, in words ("streaming", "recording"), for the exit question. */
function liveOutputs() {
  if (!engine || !gpu) return [];
  try {
    const busy = (engine.getStatus().outputs || []).filter((o) => !['stopped', 'error'].includes(o.state) && o.id !== 'virtualcam');
    return [...new Set(busy.map((o) => (o.id === 'stream' ? 'streaming' : 'recording')))];
  } catch {
    return [];
  }
}

/** Ask before ending a stream or recording. True if it's fine to exit. */
async function confirmExit() {
  if (exitConfirmed) return true;
  const live = liveOutputs();
  if (!live.length) return true;
  const what = live.join(' and ');
  const parent = win && !win.isDestroyed() ? win : undefined;
  const { response } = await dialog.showMessageBox(parent, {
    type: 'warning',
    buttons: [`Stop ${what} and exit`, 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Exit Metrr Studio',
    message: `You're still ${what}.`,
    detail: `Exiting stops it. ${live.includes('recording') ? 'The recording is finished properly first, so the file plays.' : ''}`.trim(),
  });
  return response === 0;
}

/** Start the exit (after asking, if live). */
async function requestExit() {
  if (shuttingDown) return;
  if (!(await confirmExit())) return;
  exitConfirmed = true;
  shutdown();
}

function exitStep(id, label, state = 'run') {
  trace('exit', { step: id, state });
  if (win && !win.isDestroyed()) win.webContents.send('app:exit-step', { id, label, state });
}

/** Run one shutdown step with a time limit. Never throws. */
async function step(id, label, ms, fn) {
  exitStep(id, label);
  const started = Date.now();
  let timer;
  const result = await Promise.race([
    Promise.resolve()
      .then(fn)
      .then(() => 'done', (err) => {
        logCrash(`exit: ${label} failed`, String(err?.message || err));
        return 'error';
      }),
    new Promise((resolve) => (timer = setTimeout(() => resolve('timeout'), ms))),
  ]);
  clearTimeout(timer);
  if (result === 'timeout') logCrash(`exit: ${label} didn't finish in ${ms / 1000}s`, 'skipped so Metrr still closes');
  exitStep(id, label, result === 'done' ? 'done' : 'skip');
  trace('exit step', { step: id, result, ms: Date.now() - started });
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  writeInstance({ shuttingDownSince: Date.now() });
  // The hard limit: whatever is stuck, Metrr is gone by then.
  setTimeout(() => {
    logCrash('exit: took too long', `forced after ${SHUTDOWN_LIMIT_MS / 1000}s`);
    finalExit(1);
  }, SHUTDOWN_LIMIT_MS).unref?.();
  if (win && !win.isDestroyed()) win.webContents.send('app:exiting', { live: liveOutputs() });

  // 1. Your scenes and settings are saved first, before anything can go wrong.
  await step('save', 'Saving your scenes', 1500, () => flushRendererSave());
  // 2. Recording and stream end properly (the engine finishes the file so it plays).
  const live = liveOutputs();
  if (live.length) {
    await step('outputs', live.includes('recording') ? 'Finishing the recording' : 'Ending the stream', 6000, async () => {
      await finishEditable();
      const outputs = (engine.getStatus().outputs || []).filter((o) => !['stopped', 'error'].includes(o.state));
      await Promise.all(outputs.map((o) => engine.stopOutput(o.id).catch(() => {})));
    });
  }
  // 3. Helpers and the things that hold devices or the network.
  await step('helpers', 'Stopping app audio, browser sources and chat', 2000, async () => {
    globalShortcut.unregisterAll();
    await remote?.stop();
    twitchChat?.close();
    browserSources.closeAll();
    await appAudioHost?.stopAll(1500);
  });
  // 4. Cameras, captures, audio devices and the render thread.
  if (engine && gpu) await step('engine', 'Turning off cameras, captures and audio', 5000, () => engine.stopEngine());
  exitStep('bye', 'Closed', 'done');
  finalExit(0);
}

/** Save what the window has, now (it normally saves a moment after each change). */
function flushRendererSave() {
  if (!win || win.isDestroyed()) return Promise.resolve();
  return new Promise((resolve) => {
    ipcMain.once('app:flushed', () => resolve());
    win.webContents.send('app:flush');
  });
}

/** End the process for real, taking any helper that's still around with it. */
function finalExit(code) {
  for (const pid of appAudioHost?.pids() || []) {
    try {
      process.kill(pid);
    } catch {
      /* already gone */
    }
  }
  clearRunningMarker();
  clearInstance();
  app.exit(code);
}

app.on('before-quit', (event) => {
  if (shuttingDown || secondary) return;
  event.preventDefault();
  requestExit();
});

app.on('window-all-closed', () => {
  if (!secondary) requestExit();
});

ipcMain.handle('app:exit', () => requestExit());

// ---------------------------------------------------------------------------
// Remote control (see remote-server.js and docs/remote-api.md)
// ---------------------------------------------------------------------------

let remote = null;
let remoteState = {};
let remoteStateKey = '';
let remoteSeq = 0;
const remoteWaiting = new Map(); // request id -> resolve

function startRemote() {
  const { RemoteServer } = require('./remote-server');
  remote = new RemoteServer({
    info: { app: 'Metrr Studio', version: pkg.version, api: 1 },
    state: () => ({ ...remoteState, replayBuffer: { on: outputRunning('replay'), seconds: settings.replay.seconds }, clipsFolder: clipsFolder() }),
    log: (what, details) => trace(what, details),
    // Commands are carried out by the window, which owns the scenes and the mixer.
    handle: (cmd) =>
      new Promise((resolve, reject) => {
        if (!win || win.isDestroyed() || shuttingDown) return reject(new Error('Metrr is closing.'));
        const id = ++remoteSeq;
        // Save Clip waits `after` seconds, then writes the files.
        const wait = cmd?.op === 'saveClip' || cmd?.op === 'replay' ? 8000 + Math.min(60, Math.max(0, Number(cmd.after) || settings.replay.clipAfter || 0)) * 1000 + 120000 : 8000;
        const timer = setTimeout(() => {
          remoteWaiting.delete(id);
          reject(new Error('Metrr didn’t answer in time.'));
        }, wait);
        remoteWaiting.set(id, (reply) => {
          clearTimeout(timer);
          if (reply.ok) resolve(reply.result);
          else reject(new Error(reply.error || 'That didn’t work.'));
        });
        win.webContents.send('remote:command', { id, cmd });
      }),
  });
  remote.configure(settings.remote).then(sendRemoteStatus);
}

function sendRemoteStatus() {
  if (win && !win.isDestroyed() && remote) win.webContents.send('remote:status', remoteStatus());
}
function remoteStatus() {
  const r = settings.remote;
  const nets = r.lan
    ? Object.values(require('node:os').networkInterfaces())
        .flat()
        .filter((n) => n && n.family === 'IPv4' && !n.internal)
        .map((n) => n.address)
    : [];
  return { ...remote?.status, port: r.port, lan: r.lan, enabled: r.enabled, hasPassword: Boolean(r.password), addresses: ['127.0.0.1', ...nets] };
}

ipcMain.on('remote:reply', (_e, reply) => {
  const done = remoteWaiting.get(reply?.id);
  if (!done) return;
  remoteWaiting.delete(reply.id);
  done(reply);
});
ipcMain.on('remote:state', (_e, json) => {
  if (typeof json !== 'string' || json === remoteStateKey) return;
  remoteStateKey = json;
  try {
    remoteState = JSON.parse(json);
  } catch {
    return;
  }
  remote?.broadcast(remoteState);
});
ipcMain.handle('remote:get', () => ({ ...remoteStatus(), password: settings.remote.password }));
ipcMain.handle('remote:configure', async (_e, patch) => {
  const r = settings.remote;
  if (typeof patch?.enabled === 'boolean') r.enabled = patch.enabled;
  if (Number.isInteger(patch?.port) && patch.port >= 1024 && patch.port <= 65535) r.port = patch.port;
  if (typeof patch?.lan === 'boolean') r.lan = patch.lan;
  if (typeof patch?.password === 'string') r.password = patch.password.slice(0, 128);
  if (r.enabled && !r.password) r.password = require('node:crypto').randomBytes(9).toString('base64url');
  writeJson('settings.json', settings);
  await remote?.configure(r);
  writeSuiteSoon();
  sendRemoteStatus();
  return { ...remoteStatus(), password: r.password };
});
ipcMain.handle('remote:install-streamdeck', async () => {
  const { zipFolder } = require('./zip-folder');
  const folder = path.join(__dirname, 'streamdeck', 'com.resrge.metrr.sdPlugin');
  const dest = path.join(app.getPath('temp'), 'Metrr Studio.streamDeckPlugin');
  zipFolder(folder, dest);
  // Opening it hands it to the Stream Deck app, which installs it.
  const err = await shell.openPath(dest);
  if (err) {
    shell.showItemInFolder(dest);
    return { ok: false, error: 'Stream Deck software doesn’t seem to be installed. The plugin file is shown in its folder; double-click it once Stream Deck is installed.' };
  }
  return { ok: true };
});
