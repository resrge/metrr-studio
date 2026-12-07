// Builds the Rust engine and puts it next to the crate as engine/engine.node (what app/main.js
// loads). On Windows it also makes sure FFmpeg and LLVM are available and copies FFmpeg's DLLs
// next to engine.node so Windows can find them.
//
//   node scripts/build-engine.js          release build
//   node scripts/build-engine.js --debug  debug build (faster to compile, slower to run)
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const ffmpeg = require('./setup-ffmpeg');

const debug = process.argv.includes('--debug');
const engineDir = path.join(__dirname, '..', 'engine');
const profile = debug ? 'debug' : 'release';

const libName = {
  win32: 'engine.dll',
  darwin: 'libengine.dylib',
  linux: 'libengine.so',
}[process.platform];

if (!libName) {
  console.error(`Unsupported platform: ${process.platform}`);
  process.exit(1);
}

/** FFmpeg's Rust bindings are generated with libclang (part of LLVM). */
function findLibclang() {
  const candidates = [
    process.env.LIBCLANG_PATH,
    'C:\\Program Files\\LLVM\\bin',
    'C:\\Program Files (x86)\\LLVM\\bin',
  ].filter(Boolean);
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'libclang.dll')));
}

async function main() {
  const env = { ...process.env };

  if (process.platform === 'win32') {
    if (!ffmpeg.isInstalled()) await ffmpeg.main();
    env.FFMPEG_DIR = ffmpeg.dest;

    const libclang = findLibclang();
    if (!libclang) {
      console.error('\nLLVM (libclang) is needed to build the FFmpeg bindings, and wasn\'t found.');
      console.error('Install it with:   winget install LLVM.LLVM');
      console.error('then open a new terminal and run the build again.');
      console.error('(If it\'s installed somewhere else, set LIBCLANG_PATH to the folder with libclang.dll.)');
      process.exit(1);
    }
    env.LIBCLANG_PATH = libclang;
  }

  const cargo = spawnSync('cargo', ['build', ...(debug ? [] : ['--release'])], {
    cwd: engineDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env,
  });

  if (cargo.error) {
    console.error('\nCould not run cargo. Is Rust installed? https://rustup.rs');
    process.exit(1);
  }
  if (cargo.status !== 0) process.exit(cargo.status);

  const built = path.join(engineDir, 'target', profile, libName);
  const target = path.join(engineDir, 'engine.node');

  try {
    fs.copyFileSync(built, target);
    if (process.platform === 'win32') {
      // Node loads engine.node with its own folder on the DLL search path, so FFmpeg's DLLs go here.
      const bin = path.join(ffmpeg.dest, 'bin');
      for (const dll of fs.readdirSync(bin).filter((f) => f.toLowerCase().endsWith('.dll'))) {
        fs.copyFileSync(path.join(bin, dll), path.join(engineDir, dll));
      }
    }
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM') {
      console.error('\nThe engine files are in use. Close Metrr Studio and run the build again.');
    } else {
      console.error(`\nCould not copy the engine: ${err.message}`);
    }
    process.exit(1);
  }

  console.log(`\nEngine ready (${profile}): ${path.relative(process.cwd(), target)}`);

  // The virtual camera (Windows 11): its own DLL, put next to the engine. The installer registers
  // it (regsvr32); a dev build can do that from Settings → Output → Install virtual camera.
  if (process.platform === 'win32') {
    const vcamDir = path.join(__dirname, '..', 'vcam');
    const vcam = spawnSync('cargo', ['build', ...(debug ? [] : ['--release'])], { cwd: vcamDir, stdio: 'inherit', shell: true, env });
    if (vcam.status !== 0) {
      console.error('\nThe virtual camera DLL didn\'t build (Metrr works without it).');
    } else {
      try {
        fs.copyFileSync(path.join(vcamDir, 'target', profile, 'metrr_vcam.dll'), path.join(engineDir, 'metrr_vcam.dll'));
        console.log('Virtual camera ready: engine/metrr_vcam.dll');
      } catch (err) {
        // In use by Windows' camera service while an app has the camera open.
        console.error(`\nCouldn't copy the virtual camera DLL (${err.code === 'EBUSY' || err.code === 'EPERM' ? 'an app is using the camera; close it and build again' : err.message}).`);
      }
    }
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
