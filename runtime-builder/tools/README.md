# Static Shell Toolchain Builder (`runtime-builder/tools`)

Produces three self-contained, fully static `arm64-v8a` ELF executables named `lib*.so`
for Android `jniLibs/arm64-v8a/` (W^X compliant on `targetSdk >= 29`):

- `libdsh_bash.so` — GNU Bash 5.2.37 (static `aarch64-linux-musl`, configured with `ac_cv_func_faccessat=no ac_cv_func_eaccess=no` so `$PATH` lookups avoid musl's `AT_EACCESS` `setreuid`/`setregid` fallback blocked by Android `untrusted_app` seccomp-bpf)
- `libdsh_busybox.so` — Curated BusyBox 1.37.0 (static `aarch64-linux-musl`, includes `ls`, `cat`, `sed`, `awk`, `grep`, `find`, `tar`, `gzip`, `wc`, `head`, `tail`, `cut`, `sort`, `uniq`, `tr`, `xargs`, `mkdir`, `rm`, `cp`, `mv`, `chmod`, `env`, `which`, `diff`, `patch`, etc.)
- `libdsh_rg.so` — ripgrep 14.1.1 (static `aarch64-unknown-linux-musl`)

All versions, URLs, and SHA-256 digests are pinned in [`lock.json`](./lock.json).

## Build on Linux x86_64

```bash
chmod +x runtime-builder/tools/build.sh
./runtime-builder/tools/build.sh
```

Optional environment overrides:
- `TOOLS_CACHE_DIR` — download cache directory (default: `runtime-builder/tools/.cache`)
- `TOOLS_WORK_DIR` — scratch build directory (default: `runtime-builder/tools/.work`)
- `TOOLS_OUT_DIR` — output directory (default: `runtime-builder/tools/out/arm64-v8a`)
- `TOOLS_MUSL_DIR` — pre-extracted musl cross-compiler directory
- `RUSTUP_HOME` / `CARGO_HOME` — Rust toolchain directories
- `JOBS` — parallel make jobs (default: `nproc`)
