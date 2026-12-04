# runtime-builder

Reproducible build pipeline for the DSH Instant runtime bundle that is shipped
inside the Android app's assets.

This directory is the task 01 scaffold only: it defines the shape of the output
and the constraints the pipeline has to honour. The scriptable pipeline itself
lands in task 02 (`docs/tasks/02-runtime-bundle.md`).

## What the pipeline produces

```
runtime-builder/out/dsh-runtime/            # staged tree, copied into app assets
├── runtime.json                            # runtime descriptor (version pin, hashes)
├── node/linux-arm64/node                    # pinned Node.js 24 LTS binary, statically linked
├── node/linux-arm64/lib/                    # no, only the binary + license land here
├── host/                                    # DSH harness (zero forks) + remote-host kernel patches
├── skills/                                  # bundled skills enabled for the first release
├── licenses/                                # license texts for every redistributed component
└── sha256sums.txt                          # checksums for every file above
```

## Fixed constraints

- **Node.js 24 LTS only** — the runtime is the official linux-arm64 build of a
  pinned Node 24 line (>= 24.22.3), matching the root `engines` field. Never
  build Node from source for the app.
- **Zero forks** — the harness is consumed as published upstream artefacts and
  patched only through the documented extension points (see
  `docs/upstream-prs.md`); no `patch-package`, no vendored source tree.
- **Separate dependencies for the host process** — the host bundle gets its own
  `package.json` / lockfile; it must not reuse the workspace's TypeScript-only
  dev dependency tree at runtime.
- **Office kit excluded by default** — the spreadsheet/document skills are not
  bundled in the first release (they are optional at runtime).
- **SQLite loaded lazily** by the harness at runtime, so the bundle may ship the
  `node:sqlite` built-in instead of a native addon.
- **No build step on the device** — everything that costs more than a few
  hundred ms (esbuild bundling, dependency pruning, asset compression) happens
  here, on a developer machine or CI, and the result is copied verbatim into
  `app/src/main/assets/`.

## Planned layout of the pipeline

| Path (task 02) | Purpose |
| --- | --- |
| `runtime-builder/fetch-node.mjs` | Download + verify the pinned Node linux-arm64 tarball into `runtime-builder/.cache/` |
| `runtime-builder/build-host.mjs` | Stage the upstream harness, apply the remote-host contract patches, prune deps |
| `runtime-builder/assemble.mjs` | Produce `out/dsh-runtime/` with `runtime.json`, licences and checksums |
| `runtime-builder/verify.mjs` | Re-check `sha256sums.txt`, the Node version string and the manifest |

`runtime-builder/.cache/` and `runtime-builder/out/` are git-ignored (see the
root `.gitignore`); only the scripts and the pinned manifest are committed.
