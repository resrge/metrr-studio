// electron-builder afterPack hook (macOS): signs the app "ad hoc" (no Apple Developer ID).
//
// Packaging changes Electron's files (name, icon, Info.plist), which breaks the signature Electron
// ships with, and macOS reports an app with a broken signature as "damaged". An ad-hoc signature
// is whole again: macOS then treats Metrr as an app from an unidentified developer, which opens
// with System Settings → Privacy & Security → Open Anyway (once). Apple silicon also refuses to
// run code with no signature at all.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  console.log(`  • ad-hoc signing ${app}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
};
