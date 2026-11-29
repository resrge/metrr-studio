// App Audio helper: runs in its own process (Electron utilityProcess), one per App Audio strip.
// It does the Windows per-app capture and posts the samples to the main process, which feeds
// them to the engine. If Windows' audio code crashes, only this process goes down; Metrr keeps
// running and restarts it.
//
// argv: <path to engine.node> <app executable, e.g. Discord.exe>

const [enginePath, exe] = process.argv.slice(2);
const port = process.parentPort;

let capture = null;
try {
  const engine = require(enginePath);
  capture = new engine.AppCapture(exe);
} catch (err) {
  port.postMessage({ type: 'error', text: `App audio couldn't start: ${err.message}` });
  process.exit(2);
}

let lastError;
const timer = setInterval(() => {
  const samples = capture.read();
  if (samples.length) port.postMessage({ type: 'audio', samples });
  const error = capture.error() ?? null;
  if (error !== lastError) {
    lastError = error;
    port.postMessage({ type: 'error', text: error });
  }
}, 10);

port.on('message', (e) => {
  if (e.data === 'stop') {
    clearInterval(timer);
    capture.stop();
    process.exit(0);
  }
});
