#!/usr/bin/env bash
# Reproducible standalone Android arm64-v8a Node.js 24.x builder for Android-dsh-instant.
#
# Builds a single self-contained PIE ELF executable named `libdsh_node.so`
# (W^X compliant inside Android nativeLibraryDir, targetSdk >= 35) with:
#   - Built-in node:sqlite (with FTS5)
#   - Built-in Zstd (node:zlib zstdCompressSync / zstdDecompressSync)
#   - Built-in OpenSSL + Mozilla root CA bundle, c-ares, zlib, libuv, nghttp2,
#     simdutf, small-icu (all statically linked; zero /data/data/com.termux paths)
#   - --expose-internals support and exported N-API symbols (--export-dynamic)
#   - 16 KiB ELF page alignment (-Wl,-z,max-page-size=16384)
#
# All inputs (Node version/SHA256, NDK version/SHA256, configure flags, patches)
# are pinned in lock.json.
set -euo pipefail
export LC_ALL=C

HERE="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCK="$HERE/lock.json"
CACHE_DIR="${NODE_CACHE_DIR:-$HERE/.cache}"
WORK_DIR="${NODE_WORK_DIR:-$HERE/.work}"
NDK_DIR="${ANDROID_NDK_ROOT:-$WORK_DIR/ndk/android-ndk-r28c}"
OUT_DIR="${NODE_OUT_DIR:-$HERE/out/arm64-v8a}"
JOBS="${JOBS:-$(nproc)}"

log() { printf '[node-build] %s\n' "$*" >&2; }
die() { printf '[node-build] ERROR: %s\n' "$*" >&2; exit 1; }

for tool in curl sha256sum tar unzip patch python3 ninja clang clang++ readelf file strings; do
  command -v "$tool" >/dev/null 2>&1 || die "Missing required host tool: $tool"
done

mkdir -p "$CACHE_DIR" "$WORK_DIR" "$OUT_DIR"

lock_get() {
  python3 - "$LOCK" "$1" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for part in sys.argv[2].split('.'):
    d = d[part]
if isinstance(d, list):
    for item in d:
        print(item)
else:
    print(d)
PY
}

fetch_pinned() {
  local key="$1"
  local url filename sha dest
  url="$(lock_get "$key.url")"
  filename="$(lock_get "$key.filename")"
  sha="$(lock_get "$key.sha256")"
  dest="$CACHE_DIR/$filename"

  if [ -f "$dest" ] && printf '%s  %s\n' "$sha" "$dest" | sha256sum -c - >/dev/null 2>&1; then
    log "cache hit: $filename"
    printf '%s\n' "$dest"
    return 0
  fi

  log "downloading $url"
  curl -fL -C - --retry 10 --retry-delay 2 --retry-all-errors \
    --speed-time 20 --speed-limit 10000 -sS -o "$dest.part" "$url"
  printf '%s  %s\n' "$sha" "$dest.part" | sha256sum -c - >/dev/null \
    || die "SHA256 mismatch for $filename"
  mv "$dest.part" "$dest"
  printf '%s\n' "$dest"
}

NODE_VER="$(lock_get node.version)"
API_LEVEL="$(lock_get androidApiLevel)"

# 1. Ensure pinned Android NDK
if [ ! -x "$NDK_DIR/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android${API_LEVEL}-clang++" ]; then
  NDK_ZIP="$(fetch_pinned ndk)"
  mkdir -p "$(dirname "$NDK_DIR")"
  log "extracting Android NDK to $(dirname "$NDK_DIR")"
  unzip -q "$NDK_ZIP" -d "$(dirname "$NDK_DIR")"
fi

TOOLCHAIN="$NDK_DIR/toolchains/llvm/prebuilt/linux-x86_64"
[ -d "$TOOLCHAIN/bin" ] || die "Invalid Android NDK toolchain at $TOOLCHAIN"

# 2. Extract and patch Node source tree
NODE_TAR="$(fetch_pinned node)"
SRC_DIR="$WORK_DIR/node-v${NODE_VER}"
if [ "${NODE_CLEAN:-1}" = "1" ] || [ ! -d "$SRC_DIR" ]; then
  rm -rf "$SRC_DIR"
  log "extracting node-v${NODE_VER}.tar.xz"
  tar -xJf "$NODE_TAR" -C "$WORK_DIR"

  log "applying pinned Android patches"
  while IFS= read -r rel_patch; do
    [ -n "$rel_patch" ] || continue
    log "  patch -p1 < $rel_patch"
    tr -d '\r' < "$HERE/$rel_patch" | patch -d "$SRC_DIR" -p1 --batch --forward
  done < <(lock_get patches)
fi

# Verify bundled SQLite FTS5 & Zstd are enabled in source tree
grep -q "SQLITE_ENABLE_FTS5" "$SRC_DIR/deps/sqlite/sqlite.gyp" \
  || die "Expected SQLITE_ENABLE_FTS5 in deps/sqlite/sqlite.gyp"
[ -d "$SRC_DIR/deps/zstd" ] || die "Expected bundled deps/zstd in Node $NODE_VER"

# 3. Configure and cross-compile for Android arm64 (API 29+)
export GYP_DEFINES="host_os=linux android_ndk_path=$NDK_DIR"
export CC_host="${CC_host:-clang}"
export CXX_host="${CXX_host:-clang++}"
export LINK_host="${LINK_host:-clang++}"
export AR_host="${AR_host:-ar}"
export CFLAGS_host="-O2 -Wno-error"
export CXXFLAGS_host="-O2 -Wno-error"

export CC="$TOOLCHAIN/bin/aarch64-linux-android${API_LEVEL}-clang"
export CXX="$TOOLCHAIN/bin/aarch64-linux-android${API_LEVEL}-clang++"
export AR="$TOOLCHAIN/bin/llvm-ar"
export RANLIB="$TOOLCHAIN/bin/llvm-ranlib"
export NM="$TOOLCHAIN/bin/llvm-nm"
export STRIP="$TOOLCHAIN/bin/llvm-strip"
export READELF="$TOOLCHAIN/bin/llvm-readelf"

export CFLAGS="-fPIC -O2"
export CXXFLAGS="-fPIC -O2"
export LDFLAGS="-Wl,-z,max-page-size=16384 -Wl,--export-dynamic -static-libstdc++ -llog"

mapfile -t CONFIGURE_FLAGS < <(lock_get configureFlags)

log "configuring Node v${NODE_VER} for android-arm64 (API ${API_LEVEL})"
(
  cd "$SRC_DIR"
  if [ "${NODE_CLEAN:-1}" = "1" ] || [ ! -f out/Release/build.ninja ]; then
    python3 ./configure "${CONFIGURE_FLAGS[@]}"
  fi
  log "building Release/node with ninja -j${JOBS}"
  ninja -C out/Release -j"$JOBS" node
)

# 4. Stage, strip, and verify output ELF binary
RAW_NODE="$SRC_DIR/out/Release/node"
OUT_BIN="$OUT_DIR/$(lock_get output.binary)"
[ -x "$RAW_NODE" ] || die "Expected built binary at $RAW_NODE"

cp -f "$RAW_NODE" "$OUT_BIN"
"$STRIP" --strip-unneeded "$OUT_BIN"

log "verifying $OUT_BIN"
file "$OUT_BIN"
"$READELF" -h "$OUT_BIN" | grep -q "AArch64" || die "Output binary is not AArch64"

DYN_OUT="$("$READELF" -d "$OUT_BIN")"
printf '%s\n' "$DYN_OUT" | grep -E "NEEDED|RPATH|RUNPATH" || true

# Check forbidden RPATH/RUNPATH and com.termux strings
if printf '%s\n' "$DYN_OUT" | grep -E "RPATH|RUNPATH" | grep -qi "termux"; then
  die "Forbidden Termux RPATH/RUNPATH detected"
fi
if strings "$OUT_BIN" | grep -qi "/data/data/com.termux"; then
  die "Forbidden /data/data/com.termux string detected in output binary"
fi

# Verify NEEDED contains only allowed Android NDK standard libraries
ALLOWED_REGEX="^($(lock_get output.allowedNeeded | paste -sd'|' -))$"
BAD_NEEDED=0
while IFS= read -r lib; do
  [ -n "$lib" ] || continue
  if ! printf '%s\n' "$lib" | grep -Eq "$ALLOWED_REGEX"; then
    log "DISALLOWED NEEDED library: $lib"
    BAD_NEEDED=1
  fi
done < <(printf '%s\n' "$DYN_OUT" | sed -n 's/.*Shared library: \[\(.*\)\].*/\1/p')
[ "$BAD_NEEDED" -eq 0 ] || die "Output binary links against disallowed shared libraries"

# Verify exported N-API symbols for native addon compatibility (avoid SIGPIPE with pipefail)
"$READELF" --dyn-syms -W "$OUT_BIN" | awk '/napi_module_register/{found=1} END{exit !found}' \
  || die "Expected napi_module_register to be exported in .dynsym"

# Also export Node headers for building N-API addons (e.g. flock / test addon)
HEADERS_DIR="$OUT_DIR/include/node"
rm -rf "$HEADERS_DIR"
mkdir -p "$HEADERS_DIR"
cp -f "$SRC_DIR/src/"*.h "$HEADERS_DIR/"
cp -f "$SRC_DIR/src/js_native_api.h" "$SRC_DIR/src/js_native_api_types.h" "$SRC_DIR/src/node_api.h" "$SRC_DIR/src/node_api_types.h" "$HEADERS_DIR/"

SIZE="$(stat -c%s "$OUT_BIN")"
log "Output size: $SIZE bytes ($((SIZE / 1024 / 1024)) MiB)"
(
  cd "$OUT_DIR"
  sha256sum "$(basename "$OUT_BIN")" > sha256sums.txt
  cat sha256sums.txt
)
log "SUCCESS: standalone Android arm64 Node v${NODE_VER} built and verified."
