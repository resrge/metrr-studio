// Editable recording: a recording made to be edited (in Cutline, or any editor that reads
// OpenTimelineIO).
//
// Everything goes in one folder:
//   Recording <time>.mp4      the normal recording, plus one extra audio track per mixer strip
//   sources/<name>.mkv        live sources you ticked "Record on its own" (camera, gameplay…),
//                             each at its own size, frame-aligned with the recording, with the
//                             sound of one mixer strip ("Sound in its own file"; kept while muted)
//   assets/                   images and text files your scenes showed
//   project.metrr.json        the timeline: which scene was live, where every source was and
//                             when it showed, volumes and mutes, and how the files line up
//   timeline.otio             the same files laid out as tracks, for DaVinci Resolve & co.
//
// With the vertical canvas on, the vertical version is recorded too, in the same folder and
// sharing the separate sources and assets:
//   Recording <time> (vertical).mp4, project-vertical.metrr.json, timeline-vertical.otio
// An editor opens one or the other (Cutline asks which), never both at once.
//
// Overlays (images, text, browser sources) aren't recorded as video at all: the timeline and the
// assets are enough to rebuild them as layers, which keeps 8-12 hour streams small.

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const FORMAT = 'metrr-editable';
const VERTICAL_PROJECT = 'project-vertical.metrr.json';
const ASSET_TYPES = new Set(['image', 'slideshow', 'text', 'media', 'stinger']);
const MAX_ASSET_BYTES = 200 * 1024 * 1024;
const MAX_SEPARATE = 6;

const safeName = (s) =>
  String(s || 'Source')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .trim()
    .slice(0, 60) || 'Source';

class EditableRecording {
  /**
   * @param {object} o
   * @param {object} o.engine
   * @param {string} o.folder        the recording's folder
   * @param {string} o.file          the main recording file (inside `folder`)
   * @param {object} o.settings      Metrr settings (encoder, bitrate, canvas, fps)
   * @param {object} o.collection    the engine collection JSON (parsed) at the start
   * @param {object} o.audio         the engine audio JSON (parsed) at the start
   * @param {string} [o.verticalFile] also record the vertical canvas to this file
   * @param {(what: string, details?: any) => void} [o.log]
   */
  constructor({ engine, folder, file, settings, collection, audio, verticalFile = null, log = () => {} }) {
    this.engine = engine;
    this.folder = folder;
    this.file = file;
    this.verticalFile = verticalFile;
    this.verticalStarted = false;
    this.settings = settings;
    this.log = log;
    this.startedAt = 0;
    this.timeline = [];
    this.audioTimeline = [];
    this.isos = []; // { id, key, name, type, file, source }
    this.stems = EditableRecording.stemsFrom(audio, collection);
    this.lastSceneKey = '';
    this.lastAudioKey = '';
    this.firstCollection = collection;
    this.firstAudio = audio;
  }

  /** Audio tracks after the mixes: every mixer strip, then media sources with sound. */
  static stemsFrom(audio, collection) {
    const out = [];
    const seen = new Set();
    for (const a of audio?.sources || []) {
      if (a.monitor === 'only' || seen.has(a.id)) continue;
      seen.add(a.id);
      out.push({ id: a.id, name: a.name || a.kind || 'Audio' });
    }
    for (const scene of collection?.scenes || []) {
      for (const item of scene.items || []) {
        if (!item.audio || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push({ id: item.id, name: item.name || 'Media' });
      }
    }
    return out;
  }

  /** Sources ticked "Record on its own", one per running capture. */
  static isosFrom(collection) {
    const out = [];
    const keys = new Set();
    for (const scene of collection?.scenes || []) {
      for (const item of scene.items || []) {
        if (!item.iso) continue;
        const key = JSON.stringify(item.source);
        if (keys.has(key)) continue;
        keys.add(key);
        out.push({ id: item.id, key, name: item.name || item.source.type, type: item.source.type, source: item.source, audio: item.isoAudio && item.isoAudio.id ? { id: String(item.isoAudio.id), name: String(item.isoAudio.name || '') } : null });
      }
    }
    return out;
  }

  /**
   * Start the recording (and the vertical one, if asked) and the separate sources.
   * Resolves to notes for things skipped.
   */
  async start(startMain, startVertical) {
    fs.mkdirSync(path.join(this.folder, 'sources'), { recursive: true });
    await startMain(this.stems);
    this.startedAt = Date.now();
    const skipped = [];
    if (this.verticalFile && startVertical) {
      try {
        await startVertical(this.stems);
        this.verticalStarted = true;
      } catch (err) {
        skipped.push(`Vertical canvas: ${String(err.message || err).replace(/^Error: /, '')}`);
      }
    }
    this.note(this.firstCollection);
    this.noteAudio(this.firstAudio);
    const used = new Set();
    const wanted = EditableRecording.isosFrom(this.firstCollection);
    // Each one is a video encoder: graphics cards only run so many at once (recording and
    // streaming use some too).
    for (const iso of wanted.slice(MAX_SEPARATE)) skipped.push(`${iso.name}: more than ${MAX_SEPARATE} sources on their own (untick Record on its own on ones you don't need)`);
    for (const [n, iso] of wanted.slice(0, MAX_SEPARATE).entries()) {
      let base = safeName(iso.name);
      for (let i = 2; used.has(base.toLowerCase()); i++) base = `${safeName(iso.name)} ${i}`;
      used.add(base.toLowerCase());
      const file = path.join(this.folder, 'sources', `${base}.mkv`);
      const id = `iso:${n}`;
      try {
        await this.engine.startOutput({
          id,
          path: file,
          container: 'mkv',
          // Their own encoder if one is set (Settings → Output), else the recording's.
          encoder: this.settings.isoEncoder || this.settings.recordEncoder || this.settings.encoder,
          bitrateKbps: this.settings.bitrateKbps,
          source: JSON.stringify(iso.source),
          // Only while it's on the program (its scene is live): less for the encoder to do.
          onlyLive: this.settings.editableOnlyLive !== false,
          // Its own sound (Sound in its own file), kept even while that strip is muted.
          ...(iso.audio ? { audioStrip: iso.audio.id, audioStripName: iso.audio.name || iso.name } : {}),
        });
        this.isos.push({ ...iso, outputId: id, file, onlyLive: this.settings.editableOnlyLive !== false });
      } catch (err) {
        skipped.push(`${iso.name}: ${String(err.message || err).replace(/^Error: /, '')}`);
      }
    }
    if (skipped.length) this.log('editable recording: skipped', skipped);
    return skipped;
  }

  seconds() {
    return Math.max(0, (Date.now() - this.startedAt) / 1000);
  }

  /** A new engine collection (scene switch, a source moved or shown/hidden…). */
  note(collection) {
    if (!collection || !this.startedAt) return;
    const live = (collection.scenes || []).find((s) => s.id === collection.current);
    if (!live) return;
    // Each source's own size, so an editor can turn the transform into its own placement.
    let sizes = new Map();
    try {
      sizes = new Map((this.engine.getStatus().sources || []).map((x) => [x.id, x]));
    } catch {
      /* engine busy or gone */
    }
    const items = (live.items || []).map((i) => {
      const sz = sizes.get(i.id);
      return {
        id: i.id,
        name: i.name,
        visible: i.visible !== false,
        transform: i.transform,
        source: i.source,
        ...(i.vertical ? { vertical: i.vertical } : {}),
        ...(sz?.width ? { width: sz.width, height: sz.height } : {}),
      };
    });
    if (collection.vertical?.width) this.verticalCanvas = { width: collection.vertical.width, height: collection.vertical.height };
    const entry = { scene: live.id, items, transition: collection.transition?.kind || 'cut' };
    // Sizes settle a moment after a source starts: compare without them.
    const key = JSON.stringify({ ...entry, items: items.map(({ width, height, ...rest }) => rest) });
    if (key === this.lastSceneKey) return;
    this.lastSceneKey = key;
    this.timeline.push({ t: Number(this.seconds().toFixed(3)), ...entry });
  }

  noteAudio(audio) {
    if (!audio || !this.startedAt) return;
    const strips = (audio.sources || []).map((a) => ({ id: a.id, volume: a.volume, muted: Boolean(a.muted) }));
    const key = JSON.stringify(strips);
    if (key === this.lastAudioKey) return;
    this.lastAudioKey = key;
    this.audioTimeline.push({ t: Number(this.seconds().toFixed(3)), strips });
  }

  /** Stop the separate sources and write the project. Call before the main recording stops. */
  async stop(sceneNames) {
    let status = null;
    try {
      status = this.engine.getStatus();
    } catch {
      /* engine gone */
    }
    const outputs = new Map((status?.outputs || []).map((o) => [o.id, o]));
    const fps = status?.fps || this.settings.fps || 60;
    const main = outputs.get('record');
    // Frames written so far lag a little behind (still in the encoder): count by time instead.
    const elapsedFrames = Math.round(this.seconds() * fps);
    await Promise.all(this.isos.map((iso) => this.engine.stopOutput(iso.outputId).catch(() => null)));
    // A source that never ran during the recording (its scene never went live) has no file.
    this.isos = this.isos.filter((iso) => fs.existsSync(iso.file) && fs.statSync(iso.file).size > 0);
    const assets = this.copyAssets();
    const startTick = main?.startTick ?? 0;
    const project = {
      format: FORMAT,
      version: 1,
      kind: 'recording',
      app: 'Metrr Studio',
      created: new Date(this.startedAt).toISOString(),
      canvas: { width: status?.canvasWidth || this.settings.canvasWidth, height: status?.canvasHeight || this.settings.canvasHeight, fps },
      program: {
        file: path.basename(this.file),
        frames: Math.max(main?.frames || 0, elapsedFrames - 1),
        seconds: Math.max(main?.frames || 0, elapsedFrames - 1) / fps,
        audio: [
          ...(this.settings.recordTracks?.length ? this.settings.recordTracks : [0]).map((t, i) => ({ index: i, kind: 'mix', track: t + 1, name: `Mix: Track ${t + 1}` })),
          ...this.stems.map((s, i) => ({ index: (this.settings.recordTracks?.length || 1) + i, kind: 'stem', id: s.id, name: s.name })),
        ],
      },
      sources: this.isos.map((iso) => {
        // Sources that started later than the recording (their scene came up later) line up by
        // the frame they started on.
        const o = outputs.get(iso.outputId);
        const offsetFrames = o?.startTick != null ? o.startTick - startTick : 0;
        return {
          id: iso.id,
          name: iso.name,
          type: iso.type,
          source: iso.source,
          ...this.sourceSize(iso.id),
          file: path.relative(this.folder, iso.file).split(path.sep).join('/'),
          offsetFrames,
          offsetSeconds: Number((offsetFrames / fps).toFixed(4)),
          onlyLive: Boolean(iso.onlyLive),
          // The mixer strip whose sound is in this file (also on the program's stem of the same
          // id): an editor plays one or the other, not both. Absent: the file is video only.
          ...(iso.audio ? { audioStrip: iso.audio.id, audioName: iso.audio.name } : {}),
          frames: Math.max(o?.frames || 0, elapsedFrames - 1 - Math.max(0, offsetFrames)),
        };
      }),
      scenes: sceneNames || {},
      timeline: this.timeline,
      audioTimeline: this.audioTimeline,
      assets,
    };
    const vertical = this.verticalProject(project, outputs, elapsedFrames, fps);
    if (vertical) project.variants = { vertical: VERTICAL_PROJECT };
    fs.writeFileSync(path.join(this.folder, 'project.metrr.json'), JSON.stringify(project, null, 2));
    fs.writeFileSync(path.join(this.folder, 'timeline.otio'), JSON.stringify(this.otio(project), null, 2));
    if (vertical) {
      fs.writeFileSync(path.join(this.folder, VERTICAL_PROJECT), JSON.stringify(vertical, null, 2));
      fs.writeFileSync(path.join(this.folder, 'timeline-vertical.otio'), JSON.stringify(this.otio(vertical), null, 2));
    }
    return project;
  }

  /**
   * The vertical version of the project: the same separate sources, assets and audio, laid out
   * the way the vertical canvas showed them (each source's own vertical place, or the main
   * layout fitted to the width; sources hidden from the vertical canvas stay hidden).
   */
  verticalProject(project, outputs, elapsedFrames, fps) {
    if (!this.verticalStarted || !this.verticalFile) return null;
    if (!fs.existsSync(this.verticalFile) || fs.statSync(this.verticalFile).size === 0) return null;
    const out = outputs.get('record-v');
    const size = this.verticalCanvas || { width: 1080, height: 1920 };
    const main = project.canvas;
    const vStart = out?.startTick ?? 0;
    const mainStart = outputs.get('record')?.startTick ?? 0;
    const shift = vStart - mainStart; // frames the vertical file started after the main one
    const frames = Math.max(out?.frames || 0, elapsedFrames - 1 - Math.max(0, shift));
    const timeline = project.timeline.map((entry) => ({
      ...entry,
      items: entry.items.map(({ vertical, ...item }) => ({
        ...item,
        visible: item.visible && vertical?.visible !== false,
        transform: vertical?.transform || fitWidth(item.transform, main, size),
      })),
    }));
    return {
      ...project,
      variant: 'vertical',
      main: 'project.metrr.json',
      canvas: { width: size.width, height: size.height, fps },
      program: { ...project.program, file: path.basename(this.verticalFile), frames, seconds: frames / fps },
      sources: project.sources.map((s) => ({
        ...s,
        offsetFrames: s.offsetFrames - shift,
        offsetSeconds: Number(((s.offsetFrames - shift) / fps).toFixed(4)),
      })),
      timeline: shift ? timeline.map((e) => ({ ...e, t: Math.max(0, Number((e.t - shift / fps).toFixed(3))) })) : timeline,
      audioTimeline: shift ? project.audioTimeline.map((e) => ({ ...e, t: Math.max(0, Number((e.t - shift / fps).toFixed(3))) })) : project.audioTimeline,
    };
  }

  /** The size the source itself had (the separate file may be scaled down to fit 1080p). */
  sourceSize(itemId) {
    for (let i = this.timeline.length - 1; i >= 0; i--) {
      const it = this.timeline[i].items.find((x) => x.id === itemId && x.width);
      if (it) return { width: it.width, height: it.height };
    }
    return {};
  }

  /** Copy the images / text files / videos the scenes showed, so the folder stands alone. */
  copyAssets() {
    const map = {};
    const dir = path.join(this.folder, 'assets');
    const files = new Set();
    const recorded = new Set(this.isos.map((i) => i.key));
    for (const entry of this.timeline) {
      for (const item of entry.items) {
        if (!ASSET_TYPES.has(item.source?.type)) continue;
        if (recorded.has(JSON.stringify(item.source))) continue; // already its own video
        for (const p of [item.source.path, item.source.file, ...(item.source.paths || [])]) if (typeof p === 'string' && p) files.add(p);
      }
    }
    const used = new Set();
    for (const file of files) {
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || st.size > MAX_ASSET_BYTES) continue;
        fs.mkdirSync(dir, { recursive: true });
        let name = path.basename(file);
        for (let i = 2; used.has(name.toLowerCase()); i++) name = `${path.parse(file).name} ${i}${path.extname(file)}`;
        used.add(name.toLowerCase());
        fs.copyFileSync(file, path.join(dir, name));
        map[file] = `assets/${name}`;
      } catch {
        /* missing file: the timeline keeps the original path */
      }
    }
    return map;
  }

  /** OpenTimelineIO: the recording and each separate source on its own video track. */
  otio(project) {
    const rate = project.canvas.fps;
    const rt = (value) => ({ OTIO_SCHEMA: 'RationalTime.1', rate, value });
    const range = (start, dur) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: rt(start), duration: rt(dur) });
    const clip = (name, file, frames) => ({
      OTIO_SCHEMA: 'Clip.2',
      name,
      metadata: {},
      source_range: range(0, frames),
      media_references: {
        DEFAULT_MEDIA: { OTIO_SCHEMA: 'ExternalReference.1', name, metadata: {}, target_url: pathToFileURL(path.join(this.folder, file)).href, available_range: range(0, frames) },
      },
      active_media_reference_key: 'DEFAULT_MEDIA',
      effects: [],
      markers: [],
      enabled: true,
    });
    const gap = (frames) => ({ OTIO_SCHEMA: 'Gap.1', name: '', metadata: {}, source_range: range(0, frames), effects: [], markers: [], enabled: true });
    const track = (name, kind, children) => ({ OTIO_SCHEMA: 'Track.1', name, kind, metadata: {}, source_range: null, effects: [], markers: [], enabled: true, children });
    const mainFrames = Math.max(1, Math.round(project.program.frames ?? project.program.seconds * rate));
    // Scene changes as markers on the program track, so you can jump between them.
    const markers = project.timeline
      .filter((e, i, all) => i === 0 || e.scene !== all[i - 1].scene)
      .map((e) => ({ OTIO_SCHEMA: 'Marker.2', name: project.scenes[e.scene] || 'Scene', metadata: {}, color: 'PURPLE', marked_range: range(Math.round(e.t * rate), 0), comment: '' }));
    const program = clip(path.parse(project.program.file).name, project.program.file, mainFrames);
    program.markers = markers;
    const tracks = [track('Program', 'Video', [program])];
    for (const s of project.sources) {
      const frames = Math.max(1, Math.round(s.frames ?? mainFrames));
      const fileRange = range(0, frames);
      let children;
      if (s.onlyLive) {
        // Recorded only while it was on the program: one clip per stretch, gaps in between.
        children = [];
        let at = 0;
        for (const [from, to] of liveSpans(project, s, rate, mainFrames)) {
          if (from > at) children.push(gap(from - at));
          const c = clip(s.name, s.file, to - from);
          c.source_range = range(Math.max(0, from - (s.offsetFrames || 0)), to - from);
          c.media_references.DEFAULT_MEDIA.available_range = fileRange;
          children.push(c);
          at = to;
        }
      } else {
        children = s.offsetFrames > 0 ? [gap(s.offsetFrames), clip(s.name, s.file, frames)] : [clip(s.name, s.file, frames)];
      }
      tracks.push(track(s.name, 'Video', children));
    }
    tracks.push(track('Audio', 'Audio', [clip(path.parse(project.program.file).name, project.program.file, mainFrames)]));
    return {
      OTIO_SCHEMA: 'Timeline.1',
      name: path.parse(project.program.file).name,
      metadata: { metrr: { project: 'project.metrr.json' } },
      global_start_time: null,
      tracks: { OTIO_SCHEMA: 'Stack.1', name: 'tracks', metadata: {}, source_range: null, effects: [], markers: [], enabled: true, children: tracks },
    };
  }
}

/**
 * When a source was on the program, as [from, to) frame ranges (not before its file starts): the
 * stretches of the timeline where the live scene showed it.
 */
function liveSpans(project, source, fps, end) {
  const tl = [...(project.timeline || [])].sort((a, b) => a.t - b.t);
  const key = JSON.stringify(source.source);
  const spans = [];
  for (let i = 0; i < tl.length; i++) {
    const from = Math.max(Math.round(tl[i].t * fps), source.offsetFrames || 0);
    const to = Math.min(end, i + 1 < tl.length ? Math.round(tl[i + 1].t * fps) : end);
    if (to <= from) continue;
    const shown = (tl[i].items || []).some((it) => it.visible && JSON.stringify(it.source) === key);
    if (!shown) continue;
    const last = spans.at(-1);
    if (last && last[1] >= from) last[1] = Math.max(last[1], to);
    else spans.push([from, to]);
  }
  return spans;
}

/** The main layout scaled to the vertical canvas's width and centred top to bottom (as Metrr does). */
function fitWidth(t, main, vertical) {
  const k = vertical.width / Math.max(1, main.width);
  const dy = (vertical.height - main.height * k) / 2;
  return { ...t, x: (t.x || 0) * k, y: (t.y || 0) * k + dy, scaleX: (t.scaleX ?? 1) * k, scaleY: (t.scaleY ?? 1) * k };
}

module.exports = { EditableRecording, FORMAT, VERTICAL_PROJECT, fitWidth, liveSpans };
