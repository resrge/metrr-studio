#!/bin/sh
# Builds the FFmpeg the engine uses on macOS: FFmpeg 8.1 as dynamic libraries (they ship next to
# engine.node, like the DLLs on Windows), with
#   - VideoToolbox (the Mac's hardware H.264 / HEVC encoder) and AudioToolbox
#   - x264 (software H.264) and libvpx (WebM with transparency, e.g. stingers), built in statically
#   - Secure Transport for rtmps:// (Twitch, YouTube, Kick)
# for macOS 14.2 or later, for this Mac's processor (Intel or Apple silicon).
#
#   scripts/build-ffmpeg-mac.sh          build if missing (third_party/ffmpeg-mac-<arch>)
#   scripts/build-ffmpeg-mac.sh --force  build again
#
# Needs the Xcode command line tools (xcode-select --install), pkg-config (brew install pkgconf)
# and, on Intel Macs, nasm (brew install nasm). Takes 5–15 minutes the first time.
set -eu

FFMPEG_VERSION=8.1
X264_BRANCH=stable
VPX_TAG=v1.15.2
export MACOSX_DEPLOYMENT_TARGET=14.2

ROOT=$(cd "$(dirname "$0")/.." && pwd)
ARCH=$(uname -m) # x86_64 or arm64
PREFIX="$ROOT/third_party/ffmpeg-mac-$ARCH"
WORK="$ROOT/third_party/build-mac-$ARCH"
JOBS=$(sysctl -n hw.ncpu 2>/dev/null || echo 4)

if [ "$(uname -s)" != Darwin ]; then
  echo "This builds FFmpeg for macOS; run it on a Mac." >&2
  exit 1
fi
if [ -f "$PREFIX/lib/libavcodec.dylib" ] && [ "${1:-}" != --force ]; then
  echo "FFmpeg $FFMPEG_VERSION is already in third_party/ffmpeg-mac-$ARCH."
  exit 0
fi
if ! xcode-select -p >/dev/null 2>&1; then
  echo "The Xcode command line tools are needed: run  xcode-select --install  and try again." >&2
  exit 1
fi
if ! command -v pkg-config >/dev/null 2>&1; then
  echo "pkg-config is needed: run  brew install pkgconf  and try again." >&2
  exit 1
fi
if [ "$ARCH" = x86_64 ] && ! command -v nasm >/dev/null 2>&1; then
  echo "nasm is needed on Intel Macs: run  brew install nasm  and try again." >&2
  exit 1
fi

rm -rf "$PREFIX" "$WORK"
mkdir -p "$PREFIX" "$WORK"
cd "$WORK"
FLAGS="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET -arch $ARCH"
export CFLAGS="$FLAGS" CXXFLAGS="$FLAGS" LDFLAGS="$FLAGS"
export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"

echo "== x264"
git clone --depth 1 --branch "$X264_BRANCH" https://code.videolan.org/videolan/x264.git x264 \
  || git clone --depth 1 --branch "$X264_BRANCH" https://github.com/mirror/x264.git x264
(cd x264 && ./configure --prefix="$PREFIX" --enable-static --enable-pic --disable-cli \
  && make -j"$JOBS" && make install)

echo "== libvpx"
git clone --depth 1 --branch "$VPX_TAG" https://github.com/webmproject/libvpx.git libvpx
VPX_TARGET=$([ "$ARCH" = arm64 ] && echo arm64-darwin23-gcc || echo x86_64-darwin23-gcc)
(cd libvpx && ./configure --prefix="$PREFIX" --target="$VPX_TARGET" --enable-static --disable-shared --enable-pic \
  --disable-examples --disable-tools --disable-docs --disable-unit-tests --enable-vp8 --enable-vp9 \
  --extra-cflags="$FLAGS" && make -j"$JOBS" && make install)

echo "== FFmpeg $FFMPEG_VERSION"
curl -fL --retry 3 -o ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz"
tar -xf ffmpeg.tar.xz
cd "ffmpeg-$FFMPEG_VERSION"
# pkg-config must hand x264/libvpx's static link flags to FFmpeg's shared libraries.
# Nothing may come from Homebrew: FFmpeg would happily link e.g. Homebrew's liblzma, which isn't
# on people's Macs (0.21.0's Intel build couldn't load its engine because of it).
./configure --prefix="$PREFIX" \
  --arch="$ARCH" --cc=clang \
  --enable-shared --disable-static --install-name-dir='@rpath' \
  --enable-gpl --enable-version3 \
  --disable-programs --disable-doc --disable-avdevice --disable-avfilter \
  --enable-videotoolbox --enable-audiotoolbox --enable-securetransport \
  --enable-libx264 --enable-libvpx \
  --disable-sdl2 --disable-xlib --disable-libxcb --disable-iconv --disable-lzma \
  --pkg-config-flags=--static \
  --extra-cflags="$FLAGS -I$PREFIX/include" \
  --extra-ldflags="$FLAGS -L$PREFIX/lib -Wl,-rpath,@loader_path"
make -j"$JOBS"
make install

cd "$ROOT"
rm -rf "$WORK"
# Only macOS's own libraries and each other (@rpath) are allowed.
for lib in "$PREFIX"/lib/lib*.*.dylib; do
  [ -L "$lib" ] && continue
  bad=$(otool -L "$lib" | tail -n +2 | awk '{print $1}' | grep -v -e '^@rpath/' -e '^/usr/lib/' -e '^/System/Library/' || true)
  if [ -n "$bad" ]; then
    echo "$(basename "$lib") links libraries people won't have:" >&2
    echo "$bad" >&2
    rm -rf "$PREFIX"
    exit 1
  fi
done
# Drop the static helper libraries; only FFmpeg's dylibs and headers are needed from here on.
rm -f "$PREFIX"/lib/libx264.a "$PREFIX"/lib/libvpx.a
echo
echo "FFmpeg is ready in third_party/ffmpeg-mac-$ARCH:"
ls "$PREFIX/lib"/*.dylib
