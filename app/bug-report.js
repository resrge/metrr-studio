// Bug report: the few facts needed to track a problem down, as plain text you can read before
// you share it. Nothing is sent anywhere: Metrr only saves or copies it when you ask.
//
// What's in it, and why:
//   - Metrr, Electron and engine versions: which code was running
//   - Windows version and CPU/RAM: driver and performance problems depend on them
//   - GPU name, driver version and graphics backend: most capture/render bugs are driver bugs
//   - Displays (size, scaling, refresh rate): capture and preview problems depend on them
//   - Canvas, encoder and bitrate settings: recording/streaming problems depend on them
//   - How many of each source type and mixer strip kind (no names, no files)
//   - Recent lines of Metrr's own log, with your user name, folder paths, network addresses and
//     stream keys taken out
// What's never in it: names of scenes/sources/files, stream keys, passwords, your user name or
// computer name, other apps, or anything about your accounts.

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const LOG_LINES = 250;

/** Take personal details out of a log line. */
function scrub(text, { home = os.homedir(), user = safeUser() } = {}) {
  let out = String(text);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (home) {
    // Both slash styles, and JSON-escaped backslashes.
    for (const h of new Set([home, home.replace(/\\/g, '/'), home.replace(/\\/g, '\\\\')])) out = out.replace(new RegExp(esc(h), 'gi'), '~');
  }
  if (user && user.length > 2) out = out.replace(new RegExp(`\\b${esc(user)}\\b`, 'gi'), '<user>');
  // Any other full paths: keep only the file name.
  out = out.replace(/\b[A-Za-z]:(?:\\{1,2}|\/)(?:[^\\/:*?"<>|\r\n]+(?:\\{1,2}|\/))*([^\\/:*?"<>|\r\n]*?\.[A-Za-z0-9]{1,5})\b/g, '…\\$1');
  // Stream keys / tokens and network addresses.
  out = out.replace(/\b(live_[A-Za-z0-9_]+|sk_[A-Za-z0-9]{8,}|[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}(?:-[a-z0-9]{4})?)\b/gi, '<key>');
  out = out.replace(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, (ip) => (ip === '127.0.0.1' || ip === '0.0.0.0' ? ip : '<ip>'));
  out = out.replace(/("?(?:password|key|keyEnc|token)"?\s*[:=]\s*)"[^"]*"/gi, '$1"<hidden>"');
  return out;
}

function safeUser() {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

function tail(file, lines) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.split(/\r?\n/).filter(Boolean).slice(-lines);
  } catch {
    return [];
  }
}

function countBy(list, key) {
  const out = {};
  for (const x of list) out[key(x)] = (out[key(x)] || 0) + 1;
  return Object.entries(out)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ×${n}`)
    .join(', ');
}

/**
 * @param {object} o
 * @param {Electron.App} o.app
 * @param {Electron.Screen} o.screen
 * @param {object} o.settings
 * @param {object|null} o.collection   the saved scene collection
 * @param {{adapter: string, backend: string}|null} o.gpu
 * @param {string|null} o.engineError
 * @param {string} o.logDir
 * @param {boolean} o.crashedLastTime
 */
async function buildReport({ app, screen, settings, collection, gpu, engineError, logDir, crashedLastTime }) {
  const lines = [];
  const add = (k, v) => lines.push(`${k.padEnd(14)} ${v}`);
  lines.push('Metrr Studio bug report', `Made ${new Date().toISOString()}`, '');

  add('Metrr', app.getVersion());
  add('Electron', `${process.versions.electron} (Chrome ${process.versions.chrome})`);
  add('System', process.platform === 'darwin' ? `macOS ${process.getSystemVersion?.() || os.release()} ${os.arch()}` : `${process.platform === 'win32' ? 'Windows' : process.platform} ${os.release()} ${os.arch()}`);
  const cpus = os.cpus();
  add('CPU', `${(cpus[0]?.model || 'unknown').trim()} · ${cpus.length} threads`);
  add('Memory', `${Math.round(os.totalmem() / 2 ** 30)} GB (${Math.round(os.freemem() / 2 ** 30)} GB free)`);
  add('Graphics', gpu ? `${gpu.adapter} · ${gpu.backend}` : `engine not running${engineError ? `: ${scrub(engineError)}` : ''}`);
  try {
    const info = await app.getGPUInfo('basic');
    for (const d of info.gpuDevice || []) {
      add(d.active ? 'GPU (active)' : 'GPU', `vendor ${hex(d.vendorId)} device ${hex(d.deviceId)}${d.driverVersion ? ` · driver ${d.driverVersion}` : ''}${d.driverVendor ? ` (${d.driverVendor})` : ''}`);
    }
  } catch {
    /* not available */
  }
  for (const [i, d] of screen.getAllDisplays().entries()) {
    add(i ? '' : 'Displays', `${d.size.width}×${d.size.height} @ ${Math.round(d.displayFrequency || 0)} Hz, ${Math.round(d.scaleFactor * 100)}% scaling${d.internal ? ', built-in' : ''}`);
  }
  lines.push('');

  add('Canvas', `${settings.canvasWidth}×${settings.canvasHeight} @ ${settings.fps} fps`);
  add('Encoder', `${settings.encoder} · record ${settings.bitrateKbps} kbps ${settings.recordFormat} · stream ${settings.streamBitrateKbps} kbps`);
  add('Options', [settings.editableRecording && 'editable recording', settings.remote?.enabled && 'remote control', settings.vodTrack >= 0 && 'VOD track'].filter(Boolean).join(', ') || 'none');
  if (collection) {
    const items = [];
    for (const sc of collection.scenes || []) for (const it of sc.items || []) items.push(it);
    add('Scenes', `${(collection.scenes || []).length} scenes, ${items.length} sources (${countBy(items, (i) => i.source?.type || '?') || 'none'})`);
    add('Mixer', countBy(collection.audio || [], (a) => a.kind || '?') || 'empty');
  }
  add('Last exit', crashedLastTime ? 'Metrr closed unexpectedly last time' : 'normal');
  try {
    const dumps = fs.readdirSync(path.join(app.getPath('crashDumps'), 'reports')).filter((f) => f.endsWith('.dmp'));
    if (dumps.length) add('Crash dumps', `${dumps.length} in the logs' crash folder (send them separately if asked)`);
  } catch {
    /* none */
  }
  lines.push('', `Recent log (last ${LOG_LINES} lines, personal details removed):`, '');
  for (const l of tail(path.join(logDir, 'app.log'), LOG_LINES)) lines.push(scrub(l));
  return lines.join('\n');
}

const hex = (n) => `0x${Number(n || 0).toString(16).padStart(4, '0')}`;

module.exports = { buildReport, scrub };
