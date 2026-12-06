# 任务 11：可选 Linux 环境插件 `dsh-android-linux-userland` 与 GitHub Release 发布体系

- **开发顺序**：第 11 步（最终收尾与正式发布里程碑）
- **前置依赖**：任务 07、任务 09、任务 10
- **复杂度**：**高**（PRoot/tawc 与上游 `ctx.fs`/`ctx.subprocess`/`ctx.shell` seam 完整对接、按需下载校验、APK 签名与 GitHub Release 自动化发布、全量真机回归）
- **推荐模型**：强推理 / 主力高配模型
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：D2、D4、第 8 节）；可参考 `C:\dsh go\runtime\tawcroot\`、`C:\dsh go\docs\release.md` 与更新安装流程

---

## 1. 任务目标

完成最后两块拼图，使项目达到可公开发布到 GitHub Release 的生产状态：
1. 将「完整 Linux 工具链（Ubuntu/Alpine rootfs + `git` + `python3` + `apt`/`pip`）」实现为**可选、按需下载的 Cordis 插件** `@dsh-instant/dsh-android-linux-userland`，彻底兑现 D2（默认 APK 保持轻量，重度开发用户一键安装插件即可升级为完整 Linux 环境）；
2. 搭建完整的 **GitHub Release 签名构建、产物校验与 App 内版本更新检查**，并执行全链路真机发布回归。

## 2. 核心设计要求

### 2.1 可选 Linux 环境插件（`packages/dsh-android-linux-userland/`）
1. **默认不随 APK 打包大体积 rootfs**：
   - APK 体积保持轻量（仅含 Node 24 + 静态 `bash`/`rg`/`busybox` + 上游 `dsh` 运行时）；
   - 用户在 Plugins 页面安装并启用 `@dsh-instant/dsh-android-linux-userland` 后，由插件自带的设置/管理页面（`dsh.client`）引导从 GitHub Release 资产按需下载对应 ABI 的精简 Linux rootfs tarball，做 **SHA256 强制校验**后原子解压至 `filesDir/linux-userland/`。
2. **标准 Seam 替换（对齐上游 `docs/architecture.md` 能力接缝设计）**：
   - 通过 PRoot 或 tawc（二进制改名 `lib*.so` 随插件配套或合规内置在 `nativeLibraryDir` 中，遵守 targetSdk ≥ 35 W^X）运行 guest 进程；
   - 按上游「filesystem 与 subprocess provider 共用一个执行世界」的原则，提供对应执行环境 Provider（替换或以独立 preset/环境提供 `ctx.subprocess` / `ctx.shell`，挂载工作区目录到 guest，隔离 `dsh-home/` 凭据目录，不把 `.env` 挂进 guest）；
   - 停用或卸载本插件后，自动平滑回退回任务 07 的默认轻量静态 `bash` 模式，并支持用户一键清理已下载的 rootfs 释放手机存储空间。

### 2.2 GitHub Release 发布流水线与自更新
1. **发布流水线（`.github/workflows/release.yml`）**：
   - 全部 Action 仍**100% 钉死 40 位 commit SHA**，最小 `permissions`，带 `timeout-minutes`；
   - 按 `abi` 分包构建：`android-dsh-instant-<version>-arm64-v8a.apk`（主力）与可选 `x86_64.apk`，以及独立的 `linux-userland-rootfs-arm64.tar.zst`；
   - 使用 GitHub Secrets 中的固定 Release 签名密钥签名（文档记录密钥保管与不可更换警示），生成 `SHA256SUMS.txt` 与发布元数据 `latest.json`（含 `version`、`versionCode`、`sha256`、`apkUrl`、`releaseNotes`、`minAndroidApi`）。
2. **APK 体积与架构纯净门禁（`tooling/verify-release-apk.mjs`）**：
   - 自动校验 `arm64-v8a` APK 不含其他 ABI 的 `.so`、不含未脱敏 `.env`/私钥、不含 debuggable 标志、签名完整（`apksigner verify`）、`targetSdk >= 35`、`useLegacyPackaging = true`。
3. **App 内 GitHub Release 更新检查**（Kotlin 壳层或轻量内置插件）：
   - 仅从固定官方仓库的 HTTPS `latest.json` 拉取更新信息（支持手动检查 + 可关闭的启动检查）；
   - 下载 APK 到私有缓存目录 → **强制校验 SHA256 与签名指纹一致** → 调起系统 `ACTION_INSTALL_PACKAGE`（配合 `FileProvider` 安全授权与 `REQUEST_INSTALL_PACKAGES` 权限引导）；绝不静默安装，绝不跳过 SHA256 校验。

## 3. 禁止事项
- 不得把几百 MB 的 Ubuntu rootfs 静态塞进主 APK。
- 不得把 `dsh-home/`（含 `.env` 与凭据）绑定挂载进 Linux guest 沙箱。
- 不得跳过更新包或 rootfs 的 SHA256 完整性校验。
- 不得在 CI 中使用任何未钉 40 位 SHA 的 Action，或把签名密钥打进日志。

## 4. 产出物清单
- `packages/dsh-android-linux-userland/`（可选 Linux 环境插件：Host Provider + Client 下载/状态/清理管理页 + 单测）
- `runtime-builder/linux-userland/`（精简 arm64 rootfs + PRoot/tawc 构建脚本与锁文件）
- `.github/workflows/release.yml` 与 `tooling/verify-release-apk.mjs`
- `android/app/src/main/kotlin/.../update/`（更新检查、SHA256 + 签名校验、系统安装器拉起 + 单测）
- `docs/release.md`（版本号规则、密钥保管、本地与 CI 发布步骤、故障回滚手册）

---

## 5. 验收步骤

### 5.1 自动化构建、门禁与安全校验（退出码必须为 0）
```powershell
pnpm run typecheck
pnpm run test
cd android
.\gradlew.bat :app:testArm64ReleaseUnitTest :app:lintArm64Release :app:assembleArm64Release
cd ..
node tooling/verify-release-apk.mjs android/app/build/outputs/apk/arm64/release/app-arm64-release.apk
```
必须通过全部门禁断言：
1. `apksigner verify --verbose` 验证通过；
2. APK `debuggable=false`、`targetSdk >= 35`、仅包含 `arm64-v8a` 原生库；
3. 主 APK 体积符合预期（不含 Linux rootfs，记录精确 MB 数）；
4. `.github/workflows/release.yml` 全部 `uses:` 为 40 位 SHA。

### 5.2 真机可选 Linux 插件端到端验收（物理 arm64 真机，Release 签名包）
1. **默认轻量验证**：全新安装 Release APK，确认未下载 rootfs 时 App 正常启动，默认轻量静态 `bash` + `rg` 可用。
2. **按需安装与校验**：
   - 在 Plugins 页面安装并启用 `dsh-android-linux-userland`，点击下载 rootfs，观察进度条、SHA256 校验与解压完成；
   - 在对话中让 Agent 执行 `python3 --version`、`git --version`、`uname -a`，均在 guest 内成功执行并返回结果；
   - 在 guest 内尝试读取宿主 `dsh-home/.env`，确认路径不可见或权限被拒（隔离生效）。
3. **关闭/清理回退**：停用 `dsh-android-linux-userland` 并清理 rootfs，确认立即回退到轻量静态 `bash` 模式、磁盘空间真实释放，会话记录无损。

### 5.3 真机自更新与全量发布回归验收（Release 签名包）
1. **覆盖升级演练**：使用本地静态 HTTPS/测试 Release 源发布一个高版本号 Release APK（同密钥签名），在真机旧版 App 中触发「检查更新 → 下载 → SHA256 校验 → 系统安装器覆盖安装」：
   - 覆盖安装成功后启动，确认**既有会话、设置、已安装第三方插件、远程主机列表全部完整保留**；
   - 确认运行时自动执行原子升级（任务 04）。
2. **篡改更新包/rootfs 反向验收**：
   - 修改测试更新包或 rootfs 任意 1 字节使其 SHA256 不匹配 → 确认下载后**立刻拒绝并删除损坏文件**，不拉起系统安装器、不解压 rootfs；
   - 提供不同签名证书签名的 APK → 确认校验拒绝并提示签名不匹配。
3. **最终全量黄金路径回归（Release 包，一票否决）**：
   - [ ] 并行冷启动进入本机 `dsh web`（无感认证、回环未认证请求返回 401）；
   - [ ] 手机 Plugins 页面动态安装 `plugin-e2e-canary`（含前后端 + 调用 `ctx.android`）→ 免重启 HMR 生效 → 正常交互 → 卸载干净；
   - [ ] 默认轻量 `bash` + `rg` + Android 沙箱策略正常；
   - [ ] 后台运行 Agent 回合触发系统通知并点击回跳；
   - [ ] 远程主机 QR 扫码直连（强杀重开确认免起本机 Node）+ 两台 SSH 隧道主机 `127.0.1.x` 隔离切换无串台；
   - [ ] 返回手势 5 级栈、安全区、软键盘、390px 布局与宽表格表现正常。

### 5.4 通过判定标准
- [ ] 5.1～5.3 全部通过并归档 Release 验收报告（含 APK 体积、冷启动秒数、内存峰值、`apksigner` 输出与真机回归记录）。
- [ ] `docs/upstream-prs.md` 清单清晰，全仓库零 fork 上游源码。
