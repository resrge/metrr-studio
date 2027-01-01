// Save Clip (0.23): the replay buffer's last seconds, saved as an editable clip folder that
// Metrr Cut picks up.
//
//   <clips folder>/Clip 2026-12-08 21-14-03/
//     Clip 2026-12-08 21-14-03.mp4   the program + one audio track per mixer strip
//     sources/Camera.mkv             each source recorded on its own (Editable recording on)
//     assets/                        images and text files the scenes showed
//     timeline.otio
//     project.metrr.json             written last (temporary name, then renamed): its appearance
//                                    tells Cut the clip is complete
//
// Every replay buffer is written over the same render ticks, so the files line up by frame like an
// editable recording's. The project is the editable-recording format (version 1) plus "kind":
// "clip" and a "clip" block with the requested in/out frames (the files start a little earlier,
// on a keyframe).

const fs = require('node:fs');
const path = require('node:path');
const { EditableRecording } = require('./editable-recording');

/** How long the scene history reaches back (longer than the longest buffer). */
const HISTORY_SECONDS = 15 * 60;

/** Scene and mixer changes over the last few minutes, so a clip knows what was on screen. */
class ClipHistory {
  constructor(engine) {
    // An editable recording that never records: its note() / noteAudio() keep the timeline.
    this.rec = new EditableRecording({ engine, folder: '', file: '', settings: {}, collection: null, audio: null });
    this.rec.startedAt = Date.now();
  }

  note(collection) {
    this.rec.note(collection);
    this.trim(this.rec.timeline);
  }

  noteAudio(audio) {
    this.rec.noteAudio(audio);
    this.trim(this.rec.audioTimeline);
  }

  trim(list) {
    const cutoff = this.rec.seconds() - HISTORY_SECONDS;
    // Keep the newest entry from before the cutoff: it says what was showing at the cutoff.
    let drop = 0;
    while (drop + 1 < list.length && list[drop + 1].t <= cutoff) drop++;
    if (drop) list.splice(0, drop);
  }

  /** The entries from `startWall` (ms) for `seconds`, with times relative to that start. */
  window(list, startWall, seconds) {
    const shift = (startWall - this.rec.startedAt) / 1000;
    const out = [];
    for (const e of list) {
      const t = e.t - shift;
      if (t > seconds) break;
      if (t <= 0) {
        out.length = 0; // only the newest one from before the clip, at time zero
        out.push({ ...e, t: 0 });
      } else {
        out.push({ ...e, t: Number(t.toFixed(3)) });
      }
    }
    return out;
  }
}

function stamp(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function safeName(name) {
  return (
    String(name || 'Source')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
      .replace(/[. ]+$/, '')
      .trim()
      .slice(0, 60) || 'Source'
  );
}

/** A folder name that doesn't exist yet: "Clip …", then "Clip … (2)". */
function freshFolder(root, base) {
  let dir = path.join(root, base);
  for (let i = 2; fs.existsSync(dir); i++) dir = path.join(root, `${base} (${i})`);
  return dir;
}

class Clips {
  /**
   * @param {object} o
   * @param {() => object} o.engine       the native engine (or null)
   * @param {() => object} o.settings
   * @param {() => string} o.folder       where clips go
   * @param {ClipHistory} o.history
   * @param {() => object} o.replays      { program: { id, stems }, isos: [{ outputId, id, name, type, source, audio, key }] }
   * @param {() => object} o.sceneNames   scene id → name
   * @param {object} [o.twitch]           { marker(description), clip() } → promises
   * @param {(what, details) => void} [o.log]
   * @param {(clip) => void} [o.onSaved]
   */
  constructor(o) {
    this.o = o;
    this.busy = 0;
  }

  /**
   * Save the last `seconds` (plus `after` seconds after the press). Resolves to
   * { folder, seconds, editable, label, twitch, notes }.
   */
  async save({ seconds = 30, after = 0, label = '', twitchMarker = true, twitchClip = false, source = 'app' } = {}) {
    const engine = this.o.engine();
    const replays = this.o.replays();
    if (!engine || !replays?.program) throw new Error('Replay buffer is off. Turn it on in Settings → Output → Replay buffer.');
    const settings = this.o.settings();
    const want = Math.max(1, Math.min(Number(seconds) || 30, settings.replay?.seconds || 600));
    const later = Math.max(0, Math.min(Number(after) || 0, 60));
    const pressedAt = new Date();
    const cleanLabel = String(label || '').trim().slice(0, 120);
    // Twitch first, at the moment of the press (a marker marks "now").
    const twitch = this.twitch({ marker: twitchMarker !== false, clip: Boolean(twitchClip), label: cleanLabel });
    this.busy++;
    try {
      if (later) await new Promise((r) => setTimeout(r, later * 1000));
      const root = this.o.folder();
      fs.mkdirSync(root, { recursive: true });
      const name = `Clip ${stamp(pressedAt)}`;
      const folder = freshFolder(root, name);
      fs.mkdirSync(folder, { recursive: true });
      const programFile = path.join(folder, `${path.basename(folder)}.mp4`);
      const used = new Set();
      const isoFiles = (replays.isos || []).map((iso) => {
        let base = safeName(iso.name);
        for (let i = 2; used.has(base.toLowerCase()); i++) base = `${safeName(iso.name)} ${i}`;
        used.add(base.toLowerCase());
        return { ...iso, file: path.join(folder, 'sources', `${base}.mkv`) };
      });
      const items = [{ id: replays.program.id, path: programFile }, ...isoFiles.map((i) => ({ id: i.outputId, path: i.file }))];
      const savedWall = Date.now();
      const res = await engine.saveClip(items, want + later);
      const byId = new Map(res.files.map((f) => [f.id, f]));
      const program = byId.get(replays.program.id);
      if (!program || program.error) {
        fs.rmSync(folder, { recursive: true, force: true });
        throw new Error(`Couldn't save the clip: ${program?.error || 'the replay buffer gave nothing'}`);
      }
      const notes = [];
      const isos = [];
      for (const iso of isoFiles) {
        const f = byId.get(iso.outputId);
        if (f && !f.error && fs.existsSync(iso.file)) isos.push({ ...iso, firstTick: f.firstTick, frames: f.frames });
        else if (f?.error && !/Nothing recorded yet/.test(f.error)) notes.push(`${iso.name}: ${f.error}`);
      }
      const fps = res.fps || settings.fps || 60;
      const twitchResult = await twitch;
      const project = this.project({ folder, programFile, program, isos, res, fps, savedWall, settings, replays, pressedAt, want, later, label: cleanLabel, source, twitch: twitchResult });
      const clip = { folder, label: cleanLabel, seconds: want + later, editable: isos.length > 0 };
      this.o.log?.('clip saved', { folder: path.basename(folder), seconds: clip.seconds, sources: isos.length, source, ...(notes.length ? { notes } : {}) });
      this.o.onSaved?.(clip, source);
      return { ...clip, twitch: twitchResult, notes, project: project.clip };
    } finally {
      this.busy--;
    }
  }

  /** Twitch marker / clip at the press. Never throws: what happened goes in the project. */
  async twitch({ marker, clip, label }) {
    const out = { markerId: null, clipUrl: null };
    const t = this.o.twitch;
    if (!t || (!marker && !clip)) return out;
    const jobs = [];
    if (marker) {
      jobs.push(
        t.marker(label || 'Metrr clip').then(
          (id) => (out.markerId = id || null),
          (e) => (out.markerError = String(e?.message || e)),
        ),
      );
    }
    if (clip) {
      jobs.push(
        t.clip().then(
          (url) => (out.clipUrl = url || null),
          (e) => (out.clipError = String(e?.message || e)),
        ),
      );
    }
    await Promise.all(jobs);
    return out;
  }

  /** Write timeline.otio and, last, project.metrr.json (temporary name, then renamed). */
  project({ folder, programFile, program, isos, res, fps, savedWall, settings, replays, pressedAt, want, later, label, source, twitch }) {
    const history = this.o.history;
    const frames = Math.max(1, program.frames);
    const seconds = frames / fps;
    // The program file's first frame, in wall-clock time (render ticks run at the canvas rate).
    const startWall = savedWall - ((res.toTick - program.firstTick) / fps) * 1000;
    const rec = new EditableRecording({ engine: null, folder, file: programFile, settings, collection: null, audio: null });
    rec.startedAt = startWall;
    rec.timeline = history ? history.window(history.rec.timeline, startWall, seconds) : [];
    rec.audioTimeline = history ? history.window(history.rec.audioTimeline, startWall, seconds) : [];
    rec.isos = isos.map((i) => ({ ...i }));
    rec.stems = replays.program.stems || [];
    const tracks = replays.program.tracks?.length ? replays.program.tracks : [0];
    const inFrame = Math.max(0, Math.round(res.fromTick - program.firstTick));
    const outFrame = Math.max(inFrame, Math.min(frames - 1, Math.round(res.toTick - program.firstTick)));
    const project = {
      format: 'metrr-editable',
      version: 1,
      kind: 'clip',
      app: 'Metrr Studio',
      created: new Date(startWall).toISOString(),
      canvas: { width: settings.canvasWidth, height: settings.canvasHeight, fps },
      program: {
        file: path.basename(programFile),
        frames,
        seconds,
        audio: [
          ...tracks.map((t, i) => ({ index: i, kind: 'mix', track: t + 1, name: `Mix: Track ${t + 1}` })),
          ...rec.stems.map((s, i) => ({ index: tracks.length + i, kind: 'stem', id: s.id, name: s.name })),
        ],
      },
      sources: isos.map((iso) => {
        const offsetFrames = Math.round(iso.firstTick - program.firstTick);
        return {
          id: iso.id,
          name: iso.name,
          type: iso.type,
          source: iso.source,
          ...rec.sourceSize(iso.id),
          file: path.relative(folder, iso.file).split(path.sep).join('/'),
          offsetFrames,
          offsetSeconds: Number((offsetFrames / fps).toFixed(4)),
          onlyLive: false,
          ...(iso.audio ? { audioStrip: iso.audio.id, audioName: iso.audio.name } : {}),
          frames: iso.frames,
        };
      }),
      scenes: this.o.sceneNames?.() || {},
      timeline: rec.timeline,
      audioTimeline: rec.audioTimeline,
      assets: rec.copyAssets(),
      clip: {
        label,
        source,
        pressedAt: pressedAt.toISOString(),
        requestedSeconds: want,
        afterSeconds: later,
        inFrame,
        outFrame,
        twitch,
      },
    };
    fs.writeFileSync(path.join(folder, 'timeline.otio'), JSON.stringify(rec.otio(project), null, 2));
    const tmp = path.join(folder, 'project.metrr.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(project, null, 2));
    fs.renameSync(tmp, path.join(folder, 'project.metrr.json'));
    return project;
  }
}

/**
 * The file Metrr Cut reads to find Studio's clips: %APPDATA%\Metrr\suite.json on Windows,
 * ~/Library/Application Support/Metrr/suite.json on Mac. Other apps' keys in it are kept.
 */
function writeSuite(appData, fields) {
  const file = path.join(appData, 'Metrr', 'suite.json');
  let now = {};
  try {
    now = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!now || typeof now !== 'object' || Array.isArray(now)) now = {};
  } catch {
    now = {};
  }
  const next = { ...now, ...fields };
  if (JSON.stringify(next) === JSON.stringify(now)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, file);
  return file;
}

module.exports = { Clips, ClipHistory, writeSuite, freshFolder };
