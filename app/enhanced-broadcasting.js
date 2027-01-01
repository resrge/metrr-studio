// Twitch Enhanced Broadcasting (0.20): Metrr sends several video qualities itself (like Twitch's
// transcodes, but made on your GPU), and with Dual Format also the vertical canvas, which Twitch
// shows to mobile viewers. Runs in the main process.
//
// 1. Ask Twitch's Go Live API (GetClientConfiguration, the same API as Amazon IVS multitrack)
//    which tracks to send, telling it about this PC and both canvases.
// 2. Twitch answers with each video track (canvas, size, frame rate, bitrate, encoder settings),
//    the audio bitrate and an ingest URL; the engine sends them all on one Enhanced RTMP v2
//    connection (track 0 is the main stream, plain H.264, so it works everywhere).
// Modelled on OBS Studio's multitrack video (GPL), including the request schema.

const os = require('os');

const GO_LIVE_URL = 'https://ingest.twitch.tv/api/v3/GetClientConfiguration';
const SCHEMA = '2025-01-25';

class EnhancedError extends Error {
  /** `fallback`: streaming the normal way still works. */
  constructor(message, fallback = true) {
    super(message);
    this.fallback = fallback;
  }
}

/** Plain text from Twitch's HTML status message. */
function textOf(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------------------------------------
// This PC
// ---------------------------------------------------------------------------------------------

/** "PCI\VEN_10DE&DEV_2684&SUBSYS…" → { vendor, device } */
function pciIds(s) {
  const m = /VEN_([0-9A-F]{4}).*?DEV_([0-9A-F]{4})/i.exec(String(s || ''));
  return m ? { vendor: parseInt(m[1], 16), device: parseInt(m[2], 16) } : null;
}

/**
 * GPUs from the Windows display-adapter registry keys (name, ids, VRAM, driver): `reg query`
 * output parsed into { model, vendor_id, device_id, dedicated_video_memory, driver_version }.
 */
function parseRegGpus(text) {
  const gpus = [];
  let cur = null;
  const push = () => {
    if (cur && cur.model && cur.ids) {
      gpus.push({
        model: cur.model,
        vendor_id: cur.ids.vendor,
        device_id: cur.ids.device,
        dedicated_video_memory: cur.vram || 0,
        shared_system_memory: 0,
        driver_version: cur.driver || undefined,
      });
    }
  };
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (/^HKEY_/i.test(line)) {
      push();
      cur = /\\\d{4}$/.test(line) ? {} : null;
      continue;
    }
    if (!cur) continue;
    const m = /^(\S[^\t]*?)\s+(REG_\w+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [, name, type, value] = m;
    if (name === 'DriverDesc') cur.model = value.trim();
    else if (name === 'DriverVersion') cur.driver = value.trim();
    else if (name === 'MatchingDeviceId') cur.ids = pciIds(value);
    else if (name === 'HardwareInformation.qwMemorySize' && type === 'REG_QWORD') cur.vram = Number(BigInt(value.trim()));
    else if (name === 'HardwareInformation.MemorySize' && !cur.vram) {
      if (type === 'REG_DWORD') cur.vram = parseInt(value, 16) >>> 0;
      else if (type === 'REG_BINARY') {
        const hex = value.replace(/\s+/g, '');
        // little-endian DWORD
        cur.vram = hex.length >= 8 ? parseInt(hex.slice(6, 8) + hex.slice(4, 6) + hex.slice(2, 4) + hex.slice(0, 2), 16) >>> 0 : 0;
      }
    }
  }
  push();
  // Software adapters (Microsoft Basic Render Driver) don't encode.
  return gpus.filter((g) => g.vendor_id !== 0x1414);
}

/**
 * The GPU that does the work first (Twitch reads the first one as the encoding GPU): the one
 * Metrr renders on, else the discrete card with the most memory. A PC with integrated graphics
 * (Ryzen's "AMD Radeon(TM) Graphics") lists that one first in the registry.
 */
function orderGpus(gpus, adapter) {
  const name = String(adapter || '').toLowerCase();
  const score = (g) => {
    const m = String(g.model || '').toLowerCase();
    if (name && m && (name.includes(m) || m.includes(name))) return 3;
    if (g.vendor_id === 0x10de) return 2; // NVIDIA is always a card of its own
    if ((g.dedicated_video_memory || 0) >= 2 * 1024 ** 3) return 1;
    return 0;
  };
  return [...(gpus || [])].sort((a, b) => score(b) - score(a) || (b.dedicated_video_memory || 0) - (a.dedicated_video_memory || 0));
}

/**
 * The GPUs to tell Twitch about: only the one that encodes the stream. Metrr makes every track on
 * one encoder, so listing the processor's graphics as well (a Ryzen with its graphics switched on)
 * only invites a plan for a GPU it won't use. `encoder` picks AMD or Intel graphics when the
 * stream is set to AMF or QuickSync; otherwise the first of orderGpus.
 */
function encodingGpus(gpus, adapter, encoder) {
  const ordered = orderGpus(gpus, adapter);
  // "nvenc:1" = the second NVIDIA GPU (0.24).
  const [kind, n] = String(encoder || '').split(':');
  const vendor = { nvenc: 0x10de, amf: 0x1002, qsv: 0x8086 }[kind];
  const ofVendor = vendor ? ordered.filter((g) => g.vendor_id === vendor) : [];
  const pick = ofVendor[Number(n) || 0] || ofVendor[0] || ordered[0];
  return pick ? [pick] : [];
}

/** Windows build ("10.0.22631" → 22631) and a friendly name. */
function systemOf(release = null, platform = process.platform, arch = process.arch) {
  // Not given: this computer's. On macOS that's Electron's real version ("15.7.7"); os.release()
  // there is the Darwin kernel's ("24.6.0").
  if (release == null) release = platform === 'darwin' && typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release();
  const parts = String(release).split('.');
  const build = Number(parts[2]) || 0;
  const win = platform === 'win32';
  return {
    version: win ? `${parts[0] || 10}.${parts[1] || 0}` : String(release),
    name: win ? (build >= 22000 ? 'Windows 11' : 'Windows 10') : platform === 'darwin' ? 'macOS' : 'Linux',
    build,
    release: String(build || release),
    revision: '0',
    bits: /64/.test(arch) ? 64 : 32,
    arm: /arm/.test(arch),
    armEmulation: false,
  };
}

/**
 * What Twitch asks about this PC. `gpus` comes from the registry (Windows) or Electron's GPU info.
 */
function capabilities(gpus) {
  const cpus = os.cpus() || [];
  const logical = cpus.length || 1;
  return {
    cpu: { physical_cores: Math.max(1, Math.round(logical / 2)), logical_cores: logical, speed: cpus[0] ? cpus[0].speed : undefined, name: cpus[0] ? cpus[0].model.trim() : undefined },
    memory: { total: os.totalmem(), free: os.freemem() },
    system: systemOf(),
    gpu: gpus && gpus.length ? gpus : undefined,
  };
}

// ---------------------------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------------------------

/**
 * @param o.key          stream key
 * @param o.version      Metrr's version
 * @param o.canvas       { width, height, fps } the main canvas
 * @param o.vertical     { width, height } for Dual Format, or null
 * @param o.gpus         GPU list (see capabilities)
 * @param o.maxTracks    most video tracks (null: Twitch decides)
 * @param o.maxKbps      most total bitrate in kbps (null: Twitch decides)
 * @param o.vodTrack     a separate VOD audio track is sent
 */
function buildPost(o) {
  const fr = { numerator: Math.round(o.canvas.fps) || 60, denominator: 1 };
  const canvases = [{ width: o.canvas.width, height: o.canvas.height, canvas_width: o.canvas.width, canvas_height: o.canvas.height, framerate: fr }];
  if (o.vertical) canvases.push({ width: o.vertical.width, height: o.vertical.height, canvas_width: o.vertical.width, canvas_height: o.vertical.height, framerate: fr });
  return {
    service: 'IVS',
    schema_version: SCHEMA,
    authentication: String(o.key).split('?')[0],
    client: { name: 'metrr-studio', version: o.version, supported_codecs: ['h264'] },
    capabilities: capabilities(o.gpus),
    preferences: {
      maximum_aggregate_bitrate: o.maxKbps ? Math.round(o.maxKbps) * 1000 : null,
      maximum_video_tracks: o.maxTracks ? Math.round(o.maxTracks) : null,
      vod_track_audio: Boolean(o.vodTrack),
      composition_gpu_index: 0,
      audio_samples_per_sec: 48000,
      audio_channels: 2,
      audio_max_buffering_ms: 960,
      audio_fixed_buffering: false,
      canvases,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------------------------

/** Twitch's encoder "type" (OBS encoder ids) → Metrr's encoder. */
function encoderOf(type, fallback) {
  const t = String(type || '').toLowerCase();
  if (/nvenc/.test(t)) return 'nvenc';
  if (/amf|amd/.test(t)) return 'amf';
  if (/qsv|quicksync|obs_qsv/.test(t)) return 'qsv';
  if (/x264/.test(t)) return 'x264';
  return fallback && fallback !== 'auto' ? fallback : '';
}

/**
 * Turn Twitch's configuration into what Metrr's engine needs.
 * @returns {{ url, renditions, audioKbps, warning, tracks: string[] }}
 */
function planFrom(config, o) {
  if (!config || typeof config !== 'object') throw new EnhancedError('Twitch sent an answer Metrr couldn’t read.');
  const status = config.status || {};
  if (status.result === 'error') throw new EnhancedError(textOf(status.html_en_us) || 'Twitch said no to Enhanced Broadcasting for this stream.');
  const warning = status.result === 'warning' ? textOf(status.html_en_us) : '';

  const encs = Array.isArray(config.encoder_configurations) ? config.encoder_configurations : [];
  if (!encs.length) throw new EnhancedError('Twitch didn’t send any video tracks.');
  const canvasFps = Math.round(o.canvas.fps) || 60;
  // One encoder for every track: the stream's own if it's set, else the one Twitch named for
  // track 0. (Twitch can name a different GPU's encoder per track; Metrr encodes on one GPU, and
  // a track on the processor's graphics next to the recording can't keep up.)
  const chosen = o.encoder && o.encoder !== 'auto' ? o.encoder : encoderOf(encs[0] && encs[0].type, '');
  const renditions = encs.slice(0, 8).map((e) => {
    const s = e.settings || {};
    const f = e.framerate && e.framerate.denominator ? e.framerate.numerator / e.framerate.denominator : canvasFps;
    // The engine makes lower frame rates by skipping frames: a whole fraction of the canvas rate.
    const step = Math.max(1, Math.round(canvasFps / Math.max(1, f)));
    const canvas = Number(e.canvas_index) === 1 ? 1 : 0;
    return {
      canvas,
      width: Math.max(64, Math.round(Number(e.width) || 0)) & ~1,
      height: Math.max(64, Math.round(Number(e.height) || 0)) & ~1,
      fps: Math.max(1, Math.round(canvasFps / step)),
      bitrateKbps: Math.max(100, Math.round(Number(s.bitrate) || 0)),
      keyintSec: Number.isFinite(Number(s.keyint_sec)) ? Math.round(Number(s.keyint_sec)) || 2 : 2,
      bFrames: Math.max(0, Math.round(Number(s.bf) || 0)),
      encoder: chosen,
      asked: String(e.type || ''),
      preset: typeof s.preset2 === 'string' ? s.preset2 : '',
      profile: typeof s.profile === 'string' ? s.profile : '',
    };
  });
  if (renditions.some((r) => r.canvas === 1) && !o.vertical) throw new EnhancedError('Twitch sent vertical tracks, but Dual Format is off.');
  // Track 0 must come from the main canvas (it's the one every player understands).
  if (renditions[0].canvas !== 0) {
    const i = renditions.findIndex((r) => r.canvas === 0);
    if (i < 0) throw new EnhancedError('Twitch didn’t send a track for the main canvas.');
    renditions.unshift(renditions.splice(i, 1)[0]);
  }

  // Ingest: the first RTMP(S) endpoint (RTMPS if asked for). Its "/{stream_key}" is replaced by
  // the key Twitch gave (or yours), with the config id and your key's own options (bandwidth test).
  const eps = (Array.isArray(config.ingest_endpoints) ? config.ingest_endpoints : []).filter((e) => /^rtmps?$/i.test(String(e.protocol || '')));
  const ep = eps.find((e) => (String(e.protocol).toUpperCase() === 'RTMPS') === Boolean(o.rtmps)) || eps[0];
  if (!ep || !ep.url_template) throw new EnhancedError('Twitch didn’t say where to send the stream.');
  const server = String(ep.url_template).replace(/\/?\{stream_key\}.*$/, '').replace(/\/+$/, '');
  const [userKey, userQuery = ''] = String(o.key).split('?');
  const key = ep.authentication && String(ep.authentication).trim() ? String(ep.authentication).trim() : userKey;
  const q = new URLSearchParams(key.includes('?') ? key.split('?')[1] : '');
  new URLSearchParams(userQuery).forEach((v, k) => q.append(k, v));
  const configId = config.meta && config.meta.config_id;
  if (configId) q.append('clientConfigId', configId);
  const qs = q.toString();
  const url = `${server}/${key.split('?')[0]}${qs ? `?${qs}` : ''}`;

  const live = config.audio_configurations && Array.isArray(config.audio_configurations.live) ? config.audio_configurations.live : [];
  const a0 = live.find((a) => Number(a.track_id) === 0) || live[0];
  const audioKbps = a0 && a0.settings && Number(a0.settings.bitrate) ? Math.max(64, Math.min(320, Math.round(Number(a0.settings.bitrate)))) : null;

  const tracks = renditions.map((r) => `${r.canvas === 1 ? 'Vertical ' : ''}${r.width}×${r.height} ${r.fps} fps · ${(r.bitrateKbps / 1000).toFixed(1)} Mbps`);
  // For the log: everything Twitch asked of each track (no key in it).
  const detail = renditions.map((r) => `${r.canvas === 1 ? 'V ' : ''}${r.width}x${r.height}@${r.fps} ${r.bitrateKbps}k kf${r.keyintSec}s bf${r.bFrames} ${r.preset || '-'}/${r.profile || '-'} twitch:${r.asked || '?'} → ${r.encoder || 'auto'}`);
  for (const r of renditions) delete r.asked;
  return { url, renditions, audioKbps, warning, tracks, detail, configId: configId || '' };
}

/** Ask Twitch. `fetch` is injectable for tests. */
async function getConfig(post, fetchImpl = globalThis.fetch) {
  let r;
  try {
    r = await fetchImpl(GO_LIVE_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(post) });
  } catch (err) {
    throw new EnhancedError(`Couldn’t reach Twitch (${err.message || err}).`);
  }
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = j && j.status && j.status.html_en_us ? textOf(j.status.html_en_us) : `Twitch answered ${r.status}.`;
    throw new EnhancedError(msg);
  }
  return j;
}

module.exports = { orderGpus, encodingGpus, GO_LIVE_URL, SCHEMA, EnhancedError, buildPost, planFrom, getConfig, parseRegGpus, systemOf, encoderOf, textOf, capabilities };
