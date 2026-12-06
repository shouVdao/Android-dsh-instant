#!/usr/bin/env bash
# Reproducible static arm64-v8a shell toolchain builder for Android-dsh-instant:
#   - libdsh_bash.so    (static GNU bash)
#   - libdsh_busybox.so (static trimmed busybox)
#   - libdsh_rg.so      (static ripgrep)
#
# All inputs (URLs, versions, SHA256s) are pinned in lock.json.
# Designed to run on a clean Linux x86_64 host or Docker container.
set -euo pipefail
export LC_ALL=C

HERE="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCK="$HERE/lock.json"
CACHE_DIR="${TOOLS_CACHE_DIR:-$HERE/.cache}"
WORK_DIR="${TOOLS_WORK_DIR:-$HERE/.work}"
OUT_DIR="${TOOLS_OUT_DIR:-$HERE/out/arm64-v8a}"
MUSL_DIR="${TOOLS_MUSL_DIR:-$WORK_DIR/musl}"
RUSTUP_HOME="${RUSTUP_HOME:-$WORK_DIR/rustup}"
CARGO_HOME="${CARGO_HOME:-$WORK_DIR/cargo}"
JOBS="${JOBS:-$(nproc)}"

export RUSTUP_HOME CARGO_HOME
export PATH="$CARGO_HOME/bin:$PATH"

log() { printf '[tools-build] %s\n' "$*" >&2; }
die() { printf '[tools-build] ERROR: %s\n' "$*" >&2; exit 1; }

for tool in curl sha256sum tar python3 make readelf file; do
  command -v "$tool" >/dev/null 2>&1 || die "Missing required host tool: $tool"
done

mkdir -p "$CACHE_DIR" "$WORK_DIR" "$OUT_DIR" "$MUSL_DIR"

lock_get() {
  python3 - "$LOCK" "$1" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for part in sys.argv[2].split('.'):
    d = d[part]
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

# 1. Ensure aarch64-linux-musl cross-compiler
MUSL_TGZ="$(fetch_pinned toolchain.muslCross)"
if [ ! -x "$MUSL_DIR/aarch64-linux-musl-cross/bin/aarch64-linux-musl-gcc" ]; then
  log "extracting aarch64-linux-musl-cross"
  tar -xzf "$MUSL_TGZ" -C "$MUSL_DIR"
fi
MUSL_BIN="$MUSL_DIR/aarch64-linux-musl-cross/bin"
export PATH="$MUSL_BIN:$PATH"
CROSS_PREFIX="aarch64-linux-musl-"
CC_MUSL="${MUSL_BIN}/${CROSS_PREFIX}gcc"
STRIP_MUSL="${MUSL_BIN}/${CROSS_PREFIX}strip"

# 2. Ensure pinned Rust toolchain + aarch64-unknown-linux-musl target
RUST_VER="$(lock_get toolchain.rust.toolchain)"
RUST_TARGET="$(lock_get toolchain.rust.target)"
if ! command -v cargo >/dev/null 2>&1; then
  log "installing rustup ($RUST_VER)"
  curl --proto '=https' --tlsv1.2 --retry 5 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --default-toolchain "$RUST_VER" --profile minimal
fi
rustup toolchain install "$RUST_VER" --profile minimal >/dev/null
rustup default "$RUST_VER" >/dev/null
rustup target add "$RUST_TARGET" >/dev/null

# 3. Build static GNU bash -> libdsh_bash.so
build_bash() {
  local tarfile ver src
  tarfile="$(fetch_pinned sources.bash)"
  ver="$(lock_get sources.bash.version)"
  src="$WORK_DIR/bash-$ver"
  rm -rf "$src"
  tar -xzf "$tarfile" -C "$WORK_DIR"
  log "building static GNU bash $ver"
  (
    cd "$src"
    CC="$CC_MUSL" \
    CC_FOR_BUILD="gcc -std=gnu17" \
    CFLAGS="-Os -std=gnu17 -ffunction-sections -fdata-sections" \
    LDFLAGS="-static -Wl,--gc-sections -Wl,-z,max-page-size=16384" \
    ac_cv_func_mmap_fixed_mapped=yes \
    ac_cv_func_faccessat=no \
    ac_cv_func_eaccess=no \
    bash_cv_getcwd_malloc=yes \
    bash_cv_job_control_missing=present \
    bash_cv_sys_named_pipes=present \
    bash_cv_func_sigsetjmp=present \
    ./configure \
      --host=aarch64-linux-musl \
      --enable-static-link \
      --without-bash-malloc \
      --disable-nls \
      --disable-profiling \
      --disable-rpath
    make -j"$JOBS" bash
    cp -f bash "$OUT_DIR/libdsh_bash.so"
    "$STRIP_MUSL" --strip-all "$OUT_DIR/libdsh_bash.so"
  )
}

# 4. Build static trimmed busybox -> libdsh_busybox.so
build_busybox() {
  local tarfile ver src
  tarfile="$(fetch_pinned sources.busybox)"
  ver="$(lock_get sources.busybox.version)"
  src="$WORK_DIR/busybox-$ver"
  rm -rf "$src"
  tar -xjf "$tarfile" -C "$WORK_DIR"
  log "building static trimmed busybox $ver"
  (
    cd "$src"
    make ARCH=arm64 CROSS_COMPILE="$CROSS_PREFIX" allnoconfig >/dev/null

    # Enable required core infrastructure and curated POSIX applets
    python3 - .config <<'PY'
import pathlib, re, sys

cfg_path = pathlib.Path(sys.argv[1])
text = cfg_path.read_text()

enable = [
    # Core build/runtime
    "CONFIG_STATIC",
    "CONFIG_LFS",
    "CONFIG_LONG_OPTS",
    "CONFIG_FEATURE_DEVPTS",
    "CONFIG_SHOW_USAGE",
    "CONFIG_FEATURE_VERBOSE_USAGE",
    "CONFIG_FEATURE_COMPRESS_USAGE",
    "CONFIG_UNICODE_SUPPORT",
    "CONFIG_UNICODE_USING_LOCALE",
    "CONFIG_FEATURE_CHECK_UNICODE_IN_ENV",
    # Shell (ash/sh)
    "CONFIG_SH_IS_ASH",
    "CONFIG_ASH",
    "CONFIG_ASH_OPTIMIZE_FOR_SIZE",
    "CONFIG_ASH_INTERNAL_GLOB",
    "CONFIG_ASH_BASH_COMPAT",
    "CONFIG_ASH_JOB_CONTROL",
    "CONFIG_ASH_ALIAS",
    "CONFIG_ASH_GETOPTS",
    "CONFIG_ASH_BUILTIN_ECHO",
    "CONFIG_ASH_BUILTIN_PRINTF",
    "CONFIG_ASH_BUILTIN_TEST",
    "CONFIG_ASH_CMDCMD",
    # Coreutils & text tools required by Task 03
    "CONFIG_LS", "CONFIG_FEATURE_LS_FILETYPES", "CONFIG_FEATURE_LS_FOLLOWLINKS",
    "CONFIG_FEATURE_LS_RECURSIVE", "CONFIG_FEATURE_LS_SORTFILES",
    "CONFIG_FEATURE_LS_TIMESTAMPS", "CONFIG_FEATURE_LS_USERNAME",
    "CONFIG_FEATURE_LS_COLOR", "CONFIG_FEATURE_HUMAN_READABLE",
    "CONFIG_CAT", "CONFIG_TAC",
    "CONFIG_SED",
    "CONFIG_AWK", "CONFIG_FEATURE_AWK_LIBM", "CONFIG_FEATURE_AWK_GNU_EXTENSIONS",
    "CONFIG_GREP", "CONFIG_EGREP", "CONFIG_FGREP", "CONFIG_FEATURE_GREP_CONTEXT",
    "CONFIG_FIND", "CONFIG_FEATURE_FIND_PRINT0", "CONFIG_FEATURE_FIND_MTIME",
    "CONFIG_FEATURE_FIND_MMIN", "CONFIG_FEATURE_FIND_PERM", "CONFIG_FEATURE_FIND_TYPE",
    "CONFIG_FEATURE_FIND_XDEV", "CONFIG_FEATURE_FIND_MAXDEPTH", "CONFIG_FEATURE_FIND_NEWER",
    "CONFIG_FEATURE_FIND_INUM", "CONFIG_FEATURE_FIND_EXEC", "CONFIG_FEATURE_FIND_EXEC_PLUS",
    "CONFIG_FEATURE_FIND_USER", "CONFIG_FEATURE_FIND_GROUP", "CONFIG_FEATURE_FIND_NOT",
    "CONFIG_FEATURE_FIND_DEPTH", "CONFIG_FEATURE_FIND_PAREN", "CONFIG_FEATURE_FIND_SIZE",
    "CONFIG_FEATURE_FIND_PRUNE", "CONFIG_FEATURE_FIND_DELETE", "CONFIG_FEATURE_FIND_PATH",
    "CONFIG_FEATURE_FIND_REGEX",
    "CONFIG_TAR", "CONFIG_FEATURE_TAR_CREATE", "CONFIG_FEATURE_TAR_AUTODETECT",
    "CONFIG_FEATURE_TAR_FROM", "CONFIG_FEATURE_TAR_OLDGNU_COMPATIBILITY",
    "CONFIG_FEATURE_TAR_GNU_EXTENSIONS", "CONFIG_FEATURE_TAR_LONG_OPTIONS",
    "CONFIG_FEATURE_TAR_TO_COMMAND", "CONFIG_FEATURE_TAR_UNAME_GNAME",
    "CONFIG_GZIP", "CONFIG_GUNZIP", "CONFIG_ZCAT", "CONFIG_FEATURE_GZIP_LONG_OPTIONS",
    "CONFIG_FEATURE_SEAMLESS_GZ", "CONFIG_FEATURE_SEAMLESS_BZ2", "CONFIG_FEATURE_SEAMLESS_XZ",
    "CONFIG_UNZIP", "CONFIG_FEATURE_UNZIP_CDF",
    "CONFIG_WC", "CONFIG_FEATURE_WC_LARGE",
    "CONFIG_HEAD", "CONFIG_FEATURE_FANCY_HEAD",
    "CONFIG_TAIL", "CONFIG_FEATURE_FANCY_TAIL",
    "CONFIG_CUT", "CONFIG_FEATURE_CUT_REGEX",
    "CONFIG_SORT", "CONFIG_FEATURE_SORT_BIG",
    "CONFIG_UNIQ",
    "CONFIG_TR", "CONFIG_FEATURE_TR_CLASSES", "CONFIG_FEATURE_TR_EQUIV",
    "CONFIG_XARGS", "CONFIG_FEATURE_XARGS_SUPPORT_CONFIRMATION",
    "CONFIG_FEATURE_XARGS_SUPPORT_QUOTES", "CONFIG_FEATURE_XARGS_SUPPORT_TERMOPT",
    "CONFIG_FEATURE_XARGS_SUPPORT_ZERO_TERM", "CONFIG_FEATURE_XARGS_SUPPORT_REPL_STR",
    "CONFIG_FEATURE_XARGS_SUPPORT_PARALLEL", "CONFIG_FEATURE_XARGS_SUPPORT_ARGS_FILE",
    "CONFIG_MKDIR", "CONFIG_RM", "CONFIG_RMDIR",
    "CONFIG_CP", "CONFIG_FEATURE_CP_LONG_OPTIONS",
    "CONFIG_MV", "CONFIG_CHMOD", "CONFIG_LN", "CONFIG_TOUCH",
    "CONFIG_ENV", "CONFIG_PRINTENV", "CONFIG_WHICH",
    "CONFIG_DIFF", "CONFIG_FEATURE_DIFF_LONG_OPTIONS", "CONFIG_FEATURE_DIFF_DIR",
    "CONFIG_PATCH",
    "CONFIG_ECHO", "CONFIG_FEATURE_FANCY_ECHO", "CONFIG_PRINTF",
    "CONFIG_TEST", "CONFIG_TEST1", "CONFIG_TEST2",
    "CONFIG_TRUE", "CONFIG_FALSE",
    "CONFIG_PWD", "CONFIG_DIRNAME", "CONFIG_BASENAME",
    "CONFIG_REALPATH", "CONFIG_READLINK", "CONFIG_FEATURE_READLINK_FOLLOW",
    "CONFIG_STAT", "CONFIG_FEATURE_STAT_FORMAT",
    "CONFIG_DATE", "CONFIG_FEATURE_DATE_ISOFMT", "CONFIG_SLEEP", "CONFIG_FEATURE_FANCY_SLEEP",
    "CONFIG_MKTEMP", "CONFIG_TEE", "CONFIG_SEQ", "CONFIG_YES",
    "CONFIG_UNAME", "CONFIG_ID", "CONFIG_WHOAMI",
    "CONFIG_PS", "CONFIG_FEATURE_PS_WIDE", "CONFIG_FEATURE_PS_LONG",
    "CONFIG_KILL", "CONFIG_TIMEOUT",
    "CONFIG_DU", "CONFIG_FEATURE_DU_DEFAULT_BLOCKSIZE_1K",
    "CONFIG_DF", "CONFIG_FEATURE_DF_FANCY",
    "CONFIG_MD5SUM", "CONFIG_SHA256SUM", "CONFIG_BASE64",
    "CONFIG_OD", "CONFIG_HEXDUMP", "CONFIG_XXD",
    "CONFIG_CMP", "CONFIG_COMM", "CONFIG_FOLD", "CONFIG_NL",
    "CONFIG_PASTE", "CONFIG_REV", "CONFIG_SPLIT", "CONFIG_STRINGS",
    "CONFIG_EXPR", "CONFIG_NOHUP", "CONFIG_NICE", "CONFIG_TTY",
    "CONFIG_TREE", "CONFIG_DD", "CONFIG_FEATURE_DD_SIGNAL_HANDLING",
]

for key in enable:
    pat = re.compile(rf"^# {re.escape(key)} is not set$", re.M)
    if pat.search(text):
        text = pat.sub(f"{key}=y", text)
    elif f"{key}=" not in text:
        text += f"\n{key}=y\n"

# Explicitly disable TC (broken on newer Linux headers in busybox 1.37)
text = re.sub(r"^CONFIG_TC=y$", "# CONFIG_TC is not set", text, flags=re.M)
cfg_path.write_text(text)
PY

    yes "" | make ARCH=arm64 CROSS_COMPILE="$CROSS_PREFIX" oldconfig >/dev/null || true
    make -j"$JOBS" ARCH=arm64 CROSS_COMPILE="$CROSS_PREFIX" \
      HOSTCC="gcc -std=gnu17" \
      EXTRA_CFLAGS="-Os" \
      EXTRA_LDFLAGS="-Wl,-z,max-page-size=16384" \
      busybox
    cp -f busybox "$OUT_DIR/libdsh_busybox.so"
    "$STRIP_MUSL" --strip-all "$OUT_DIR/libdsh_busybox.so"
  )
}

# 5. Build static ripgrep -> libdsh_rg.so
build_ripgrep() {
  local tarfile ver src
  tarfile="$(fetch_pinned sources.ripgrep)"
  ver="$(lock_get sources.ripgrep.version)"
  src="$WORK_DIR/ripgrep-$ver"
  rm -rf "$src"
  tar -xzf "$tarfile" -C "$WORK_DIR"
  log "building static ripgrep $ver"
  (
    cd "$src"
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER="$CC_MUSL" \
    CARGO_PROFILE_RELEASE_LTO=true \
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
    CARGO_PROFILE_RELEASE_OPT_LEVEL=z \
    CARGO_PROFILE_RELEASE_STRIP=symbols \
    RUSTFLAGS="-C target-feature=+crt-static -C link-arg=-static -C link-arg=-Wl,-z,max-page-size=16384" \
      cargo build --release --target "$RUST_TARGET" --locked
    cp -f "target/$RUST_TARGET/release/rg" "$OUT_DIR/libdsh_rg.so"
    "$STRIP_MUSL" --strip-all "$OUT_DIR/libdsh_rg.so"
  )
}

build_bash
build_busybox
build_ripgrep

# 6. Verify all output ELFs & total size budget
log "verifying output ELF binaries in $OUT_DIR"
TOTAL_BYTES=0
BUDGET="$(lock_get sizeBudgetBytes)"

for bin in libdsh_bash.so libdsh_busybox.so libdsh_rg.so; do
  path="$OUT_DIR/$bin"
  [ -f "$path" ] || die "Missing output binary: $path"
  size="$(stat -c%s "$path")"
  TOTAL_BYTES=$((TOTAL_BYTES + size))
  log "$bin: $size bytes"
  file "$path"
  readelf -h "$path" | grep -q "AArch64" || die "$bin is not AArch64"
  if readelf -d "$path" 2>/dev/null | grep -E "NEEDED|RPATH|RUNPATH"; then
    die "$bin has unexpected dynamic NEEDED/RPATH/RUNPATH entries (expected fully static)"
  fi
  if strings "$path" | grep -qi "/data/data/com.termux"; then
    die "$bin contains forbidden com.termux path reference"
  fi
done

log "Total static tools size: $TOTAL_BYTES bytes (budget: $BUDGET bytes)"
if [ "$TOTAL_BYTES" -gt "$BUDGET" ]; then
  die "Total size $TOTAL_BYTES exceeds budget $BUDGET"
fi

(
  cd "$OUT_DIR"
  sha256sum libdsh_bash.so libdsh_busybox.so libdsh_rg.so > sha256sums.txt
  cat sha256sums.txt
)
log "SUCCESS: static shell toolchain built and verified."
