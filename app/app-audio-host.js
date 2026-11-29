// Runs each App Audio strip's capture in a helper process (see app-audio-helper.js) and feeds
// what it captures into the engine. A helper that dies is logged, its strip says so, and it is
// started again after a pause that grows if it keeps dying.

const path = require('node:path');
const { utilityProcess } = require('electron');

const HELPER = path.join(__dirname, 'app-audio-helper.js');
const RESTART_MS = [2000, 5000, 15000, 30000];

class AppAudioHost {
  /**
   * @param {object} engine the loaded engine module
   * @param {string} enginePath its file (the helper loads its own copy)
   * @param {(what: string, details: any) => void} log
   */
  constructor(engine, enginePath, log, onChange = () => {}) {
    this.onChange = onChange;
    this.engine = engine;
    this.enginePath = enginePath;
    this.log = log;
    this.helpers = new Map(); // strip id -> { exe, child, stopping, crashes, timer }
  }

  /** Match the helpers to the App Audio strips that should run: [{ id, device, name }]. */
  sync(strips) {
    const want = new Map(strips.filter((s) => s.device).map((s) => [s.id, s]));
    for (const [id, h] of this.helpers) {
      const s = want.get(id);
      if (!s || s.device.toLowerCase() !== h.exe.toLowerCase()) this.stop(id);
    }
    for (const [id, s] of want) {
      if (!this.helpers.has(id)) {
        this.helpers.set(id, { exe: s.device, name: s.name || s.device, child: null, stopping: false, crashes: 0, timer: null, startedAt: 0 });
        this.start(id);
      }
    }
  }

  start(id) {
    const h = this.helpers.get(id);
    if (!h || h.stopping) return;
    h.timer = null;
    h.startedAt = Date.now();
    let child;
    try {
      child = utilityProcess.fork(HELPER, [this.enginePath, h.exe], { serviceName: `Metrr App Audio (${h.exe})`, stdio: 'ignore' });
    } catch (err) {
      this.engine.setAppAudioError(id, `App audio couldn't start: ${err.message}`);
      return;
    }
    h.child = child;
    child.once('spawn', () => this.onChange());
    child.on('message', (msg) => {
      if (!msg || this.helpers.get(id) !== h) return;
      if (msg.type === 'audio' && msg.samples) {
        const samples = msg.samples instanceof Float32Array ? msg.samples : Float32Array.from(msg.samples);
        this.engine.pushAppAudio(id, samples);
      } else if (msg.type === 'error') {
        this.engine.setAppAudioError(id, msg.text || null);
      }
    });
    child.on('exit', (code) => {
      if (this.helpers.get(id) !== h || h.stopping) return;
      h.child = null;
      // A helper that ran a good while before dying starts the back-off over.
      if (Date.now() - h.startedAt > 60_000) h.crashes = 0;
      const wait = RESTART_MS[Math.min(h.crashes, RESTART_MS.length - 1)];
      h.crashes += 1;
      this.log('app audio helper stopped', { strip: h.name, app: h.exe, exitCode: code, restartInMs: wait });
      this.engine.setAppAudioError(id, `Windows' app audio capture for ${h.exe} crashed. Metrr kept running; trying again in ${Math.round(wait / 1000)} s.`);
      h.timer = setTimeout(() => this.start(id), wait);
    });
  }

  stop(id) {
    const h = this.helpers.get(id);
    if (!h) return;
    h.stopping = true;
    clearTimeout(h.timer);
    this.helpers.delete(id);
    const child = h.child;
    if (!child) return;
    try {
      child.postMessage('stop');
    } catch {
      /* already gone */
    }
    // If it doesn't leave on its own (a stuck driver), end it.
    setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }, 2000);
  }

  /** Stop every helper; resolves once they've all left (or were ended after `timeoutMs`). */
  stopAll(timeoutMs = 1500) {
    const children = [...this.helpers.values()].map((h) => h.child).filter(Boolean);
    for (const id of [...this.helpers.keys()]) this.stop(id);
    const gone = children.map(
      (child) =>
        new Promise((resolve) => {
          if (child.pid === undefined) return resolve();
          child.once('exit', resolve);
          setTimeout(() => {
            try {
              child.kill();
            } catch {
              /* already gone */
            }
            resolve();
          }, timeoutMs);
        }),
    );
    return Promise.all(gone);
  }

  /** Process ids of the running helpers (for the final clean-up). */
  pids() {
    return [...this.helpers.values()].map((h) => h.child?.pid).filter(Boolean);
  }
}

module.exports = { AppAudioHost };
