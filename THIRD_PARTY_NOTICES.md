# Third-Party Notices and Brand Asset Attribution

All original source code in this repository is licensed under the [MIT License](LICENSE), **except** for the third-party copyrighted brand assets and upstream dependencies disclosed below.

---

## Excluded from MIT License: DeepSeek Harness Brand Icon

The Android application launcher icon assets listed below are derived from the official application icon of upstream [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`apps/desktop/resources/icon.svg`, `apps/web/public/icon-512.png`, and `apps/web/public/icon-maskable-512.png`):

- `android/app/src/main/res/drawable/ic_launcher_background.xml`
- `android/app/src/main/res/drawable/ic_launcher_foreground.xml`
- `android/app/src/main/res/drawable/ic_launcher_monochrome.xml`
- `android/app/src/main/res/drawable/ic_stat_dsh.xml`
- `android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml`
- `android/app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml`
- `android/app/src/main/res/mipmap-mdpi/ic_launcher.png`, `ic_launcher_round.png`
- `android/app/src/main/res/mipmap-hdpi/ic_launcher.png`, `ic_launcher_round.png`
- `android/app/src/main/res/mipmap-xhdpi/ic_launcher.png`, `ic_launcher_round.png`
- `android/app/src/main/res/mipmap-xxhdpi/ic_launcher.png`, `ic_launcher_round.png`
- `android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png`, `ic_launcher_round.png`

**Copyright & Licensing Terms:**

- **Copyright Holder**: Copyright © 2026 DeepSeek AI. All rights reserved.
- **Not Covered by MIT**: These icon files are **explicitly excluded** from this repository's [MIT License](LICENSE).
- **Basis of Use**: Referenced solely in this Android port of DeepSeek Harness (`dsh instant`) in accordance with upstream's permission allowing compatible ports/forks to reference the official DeepSeek Harness icon. This repository is an independent community port and is not an official release endorsed by DeepSeek AI.
- **Downstream Forks / Rebranding**: Any downstream fork or redistribution that is not a DeepSeek Harness port, or that wishes to distribute under pure MIT terms, must replace the icon files listed above with its own artwork.

---

## Upstream & Bundled Open-Source Components

- **DeepSeek Harness (`@deepseek-ai/dsh`)** — MIT License (Copyright © 2026 DeepSeek AI); consumed unmodified at build/package time (zero-fork). See upstream's `THIRD_PARTY_NOTICES.md` for its transitive runtime dependency licenses.
- **Node.js, GNU Bash, BusyBox, Ripgrep, Alpine Linux, tawcroot, ZXing Core, Kotlinx Coroutines** — each remains under its respective upstream open-source license; pinned source versions and SHA-256 checksums are recorded under `runtime-builder/` and `android/gradle/libs.versions.toml`.
