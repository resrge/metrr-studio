// Downloads the FFmpeg libraries the engine is built against (Windows).
//
// Uses BtbN's GPL "shared" build of FFmpeg 8.1: DLLs, headers and .lib import libraries,
// with NVENC, AMD AMF, Intel QuickSync and x264 built in. Unpacked to third_party/ffmpeg.
//
//   node scripts/setup-ffmpeg.js          download if missing
//   node scripts/setup-ffmpeg.js --force  download again
//
// On macOS, scripts/build-ffmpeg-mac.sh builds FFmpeg instead; on Linux the engine uses the system FFmpeg (
// apt install libavcodec-dev libavformat-dev libavutil-dev). This script does nothing there.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const VERSION = '8.1';
const NAME = `ffmpeg-n${VERSION}-latest-win64-gpl-shared-${VERSION}`;
const URL = `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/${NAME}.zip`;

const root = path.join(__dirname, '..');
const thirdParty = path.join(root, 'third_party');
const dest = path.join(thirdParty, 'ffmpeg');

function isInstalled() {
  return (
    fs.existsSync(path.join(dest, 'include', 'libavcodec', 'avcodec.h')) &&
    fs.existsSync(path.join(dest, 'lib', 'avcodec.lib')) &&
    fs.existsSync(path.join(dest, 'bin'))
  );
}

async function download(url, file) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(file);
  let got = 0;
  let lastShown = 0;
  for await (const chunk of res.body) {
    out.write(chunk);
    got += chunk.length;
    if (total && got - lastShown > 2_000_000) {
      lastShown = got;
      process.stdout.write(`\r  ${Math.round((got / total) * 100)}%  (${(got / 1e6).toFixed(0)} / ${(total / 1e6).toFixed(0)} MB)`);
    }
  }
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  process.stdout.write('\n');
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('Not on Windows: the engine uses your system FFmpeg (via pkg-config). Nothing to do.');
    return;
  }
  const force = process.argv.includes('--force');
  if (isInstalled() && !force) {
    console.log(`FFmpeg ${VERSION} is already in third_party/ffmpeg.`);
    return;
  }

  fs.mkdirSync(thirdParty, { recursive: true });
  const zip = path.join(thirdParty, `${NAME}.zip`);
  console.log(`Downloading FFmpeg ${VERSION} (about 90 MB)…\n  ${URL}`);
  await download(URL, zip);

  console.log('Unpacking…');
  fs.rmSync(dest, { recursive: true, force: true });
  fs.rmSync(path.join(thirdParty, NAME), { recursive: true, force: true });
  // Windows 10+ ships bsdtar, which reads zip files.
  const tar = spawnSync('tar', ['-xf', zip, '-C', thirdParty], { stdio: 'inherit' });
  if (tar.status !== 0) throw new Error('Could not unpack the zip (tar failed).');
  fs.renameSync(path.join(thirdParty, NAME), dest);
  fs.rmSync(zip, { force: true });

  if (!isInstalled()) {
    throw new Error('The download did not contain the expected include/, lib/*.lib and bin/ folders.');
  }
  console.log('FFmpeg is ready in third_party/ffmpeg.');
}

module.exports = { isInstalled, dest, main };

if (require.main === module) {
  main().catch((err) => {
    console.error(`\nFFmpeg setup failed: ${err.message}`);
    console.error('You can also download the zip yourself from the URL above and unpack it so that');
    console.error('third_party/ffmpeg/include, third_party/ffmpeg/lib and third_party/ffmpeg/bin exist.');
    process.exit(1);
  });
}
