// VST3 helper (0.23): Metrr's own program, run as plain Node (ELECTRON_RUN_AS_NODE=1), hosts the
// mic's VST3 plugins in a process of their own so a plugin that crashes can't take the stream with
// it. It sits next to engine.node (outside the asar archive) and talks to the engine over its
// stdin/stdout; everything else happens in the engine (vst::host_main).
const path = require('node:path');

try {
  require(path.join(__dirname, 'engine.node')).vstHostMain();
} catch (err) {
  process.stderr.write(`VST helper: ${err && err.message}\n`);
  process.exit(1);
}
