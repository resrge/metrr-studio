#!/bin/sh
# Builds Metrr Studio for macOS on a Mac: FFmpeg (first time only), the engine, the tests, then
# the app as a .dmg (to install) and a .zip (what the in-app updater downloads), plus
# latest-mac-<arch>.json for metrrstudio.com/updates. Output goes to dist/.
#
#   sh scripts/build-mac.sh                 full build for this Mac's processor
#   sh scripts/build-mac.sh --skip-tests    skip the tests
#   sh scripts/build-mac.sh --keep-build    keep package.json's buildStamp (default: today)
#   sh scripts/build-mac.sh --publish       also upload to the GitHub release v<version> (gh CLI)
#
# Needs: Xcode command line tools (xcode-select --install), Node.js 20+, Rust (https://rustup.rs),
# pkg-config (brew install pkgconf), and on Intel Macs nasm (brew install nasm).
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
SKIP_TESTS=0; KEEP_BUILD=0; PUBLISH=0
for a in "$@"; do
  case "$a" in
    --skip-tests) SKIP_TESTS=1 ;;
    --keep-build) KEEP_BUILD=1 ;;
    --publish) PUBLISH=1 ;;
    *) echo "Unknown option: $a" >&2; exit 2 ;;
  esac
done

step() { printf '\n\033[1;36m== %s\033[0m\n' "$1"; }
fail() { printf '\033[1;31m%s\033[0m\n' "$1" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] || fail "Run this on a Mac."
command -v node >/dev/null || fail "Node.js is needed: https://nodejs.org (or brew install node)."
command -v cargo >/dev/null || fail "Rust is needed: https://rustup.rs"
xcode-select -p >/dev/null 2>&1 || fail "The Xcode command line tools are needed: xcode-select --install"
ARCH=$(uname -m)
[ "$ARCH" = arm64 ] && EB_ARCH=arm64 || EB_ARCH=x64
command -v pkg-config >/dev/null || fail "pkg-config is needed: brew install pkgconf"
if [ "$ARCH" = x86_64 ] && ! command -v nasm >/dev/null; then fail "nasm is needed on Intel Macs: brew install nasm"; fi

VERSION=$(node -p "require('./package.json').version")
if [ "$KEEP_BUILD" = 1 ] || [ -n "${METRR_BUILD:-}" ]; then
  BUILD=${METRR_BUILD:-$(node -p "require('./package.json').buildStamp")}
else
  BUILD=$(date +%Y%m%d)
fi
# Same as build-installer.ps1: only the buildStamp line changes.
node -e "
const fs = require('fs');
const t = fs.readFileSync('package.json', 'utf8');
fs.writeFileSync('package.json', t.replace(/\"buildStamp\"\s*:\s*\"[^\"]*\"/, '\"buildStamp\": \"$BUILD\"'));"
export METRR_BUILD="$BUILD"
printf '\033[1;32mMetrr Studio v%s build %s for macOS (%s)\033[0m\n' "$VERSION" "$BUILD" "$EB_ARCH"

step "Installing dependencies"
if [ -f package-lock.json ]; then npm ci; else npm install; fi

step "Building FFmpeg (first time only) and the engine"
export MACOSX_DEPLOYMENT_TARGET=14.2
node scripts/build-engine.js
ls engine/engine.node engine/libavcodec.*.dylib >/dev/null 2>&1 || fail "The engine or FFmpeg's libraries are missing after the build."
# Everything the engine loads must come with the app or with macOS (not Homebrew, not this Mac).
for f in engine/engine.node engine/*.dylib; do
  bad=$(otool -L "$f" | tail -n +2 | awk '{print $1}' | grep -v -e '^@rpath/' -e '^/usr/lib/' -e '^/System/Library/' -e 'libengine.dylib$' || true)
  [ -z "$bad" ] || fail "$(basename "$f") links libraries people won't have: $bad"
done

if [ "$SKIP_TESTS" = 0 ]; then
  step "Running tests"
  npm test
  FF="$ROOT/third_party/ffmpeg-mac-$ARCH"
  (cd engine && FFMPEG_DIR="$FF" PKG_CONFIG_PATH="$FF/lib/pkgconfig" DYLD_FALLBACK_LIBRARY_PATH="$FF/lib" \
    cargo test --profile fasttest --lib)
fi

step "Packaging (dmg + zip)"
rm -rf "dist/mac" "dist/mac-arm64"
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac "--$EB_ARCH" --publish never

ZIP="dist/MetrrStudio-$VERSION-build$BUILD-mac-$EB_ARCH.zip"
DMG="dist/MetrrStudio-$VERSION-build$BUILD-mac-$EB_ARCH.dmg"
[ -f "$ZIP" ] && [ -f "$DMG" ] || fail "Expected $DMG and $ZIP in dist/."

step "Writing latest-mac-$EB_ARCH.json"
SHA=$(shasum -a 256 "$ZIP" | cut -d' ' -f1)
MANIFEST="dist/latest-mac-$EB_ARCH.json"
node -e "
require('fs').writeFileSync('$MANIFEST', JSON.stringify({
  version: '$VERSION', build: '$BUILD',
  url: 'https://metrrstudio.com/updates/$(basename "$ZIP")',
  dmg: 'https://metrrstudio.com/updates/$(basename "$DMG")',
  sha256: '$SHA', notes: '', date: new Date().toISOString().slice(0, 10),
}, null, 2));"
echo "sha256 $SHA"

if [ "$PUBLISH" = 1 ]; then
  step "Uploading to the GitHub release v$VERSION"
  command -v gh >/dev/null || fail "GitHub CLI (gh) not found: brew install gh, then gh auth login."
  gh release view "v$VERSION" >/dev/null 2>&1 || fail "No GitHub release v$VERSION yet. Publish the Windows release first (build-installer.ps1 -Publish)."
  gh release upload "v$VERSION" "$DMG" "$ZIP" --clobber
fi

printf '\n\033[1;32mDone.\033[0m\n  %s   (install: open it and drag Metrr Studio to Applications)\n  %s   (in-app updates)\n  %s\n' "$DMG" "$ZIP" "$MANIFEST"
