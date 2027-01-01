// Downloads ONNX Runtime (Microsoft, MIT licence), which runs the background-removal model
// (0.23). The engine loads it at run time from next to engine.node, so nothing links against it:
// without it, Metrr works and background removal says it's missing.
//
//   node scripts/setup-onnxruntime.js          download if missing, copy next to engine.node
//   node scripts/setup-onnxruntime.js --force  download again
//
// Windows: onnxruntime.dll (x64). Mac: libonnxruntime.dylib for this Mac's processor (or the one
// in TARGET_ARCH=arm64|x86_64 when building for the other one). Linux (development): pip's
// onnxruntime can be pointed at with METRR_ORT_PATH instead.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const VERSION = '1.22.0';
const root = path.join(__dirname, '..');
const thirdParty = path.join(root, 'third_party');
const engineDir = path.join(root, 'engine');

function target() {
  if (process.platform === 'win32') return { name: `onnxruntime-win-x64-${VERSION}`, ext: 'zip', lib: 'onnxruntime.dll', out: 'onnxruntime.dll' };
  if (process.platform === 'darwin') {
    const arch = (process.env.TARGET_ARCH || (process.arch === 'arm64' ? 'arm64' : 'x86_64')) === 'arm64' ? 'arm64' : 'x86_64';
    return { name: `onnxruntime-osx-${arch}-${VERSION}`, ext: 'tgz', lib: `libonnxruntime.${VERSION}.dylib`, out: 'libonnxruntime.dylib' };
  }
  return null;
}

async function download(url, file) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
  const out = fs.createWriteStream(file);
  for await (const chunk of res.body) out.write(chunk);
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
}

async function main() {
  const t = target();
  if (!t) {
    console.log('ONNX Runtime: not on Windows or Mac, skipped (set METRR_ORT_PATH to a libonnxruntime to try background removal).');
    return null;
  }
  const dir = path.join(thirdParty, t.name);
  const lib = path.join(dir, 'lib', t.lib);
  if (!fs.existsSync(lib) || process.argv.includes('--force')) {
    fs.mkdirSync(thirdParty, { recursive: true });
    const archive = path.join(thirdParty, `${t.name}.${t.ext}`);
    const url = `https://github.com/microsoft/onnxruntime/releases/download/v${VERSION}/${t.name}.${t.ext}`;
    console.log(`Downloading ONNX Runtime ${VERSION} (for background removal)…\n  ${url}`);
    await download(url, archive);
    fs.rmSync(dir, { recursive: true, force: true });
    // Windows 10+ ships bsdtar, which reads zip files too.
    const tar = spawnSync('tar', ['-xf', archive, '-C', thirdParty], { stdio: 'inherit' });
    if (tar.status !== 0) throw new Error('Could not unpack ONNX Runtime (tar failed).');
    fs.rmSync(archive, { force: true });
    if (!fs.existsSync(lib)) throw new Error(`The download did not contain lib/${t.lib}.`);
  }
  const dest = path.join(engineDir, t.out);
  fs.copyFileSync(lib, dest);
  // Its licence travels with it.
  for (const f of ['LICENSE', 'ThirdPartyNotices.txt']) {
    const src = path.join(dir, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(engineDir, 'models', `onnxruntime-${f}`));
  }
  console.log(`ONNX Runtime ready: ${path.relative(process.cwd(), dest)}`);
  return dest;
}

module.exports = { main, VERSION };

if (require.main === module) {
  main().catch((err) => {
    console.error(`\nONNX Runtime setup failed: ${err.message}`);
    console.error('Metrr still builds and works; background removal will say ONNX Runtime is missing.');
    process.exit(0);
  });
}
