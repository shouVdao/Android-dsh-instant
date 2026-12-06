# Task 06 真机端到端证据（Plugin Manager / Profile / 安全模式）

记录时间：2026-12-05（America/New_York）。设备：Xiaomi `24069RA21C`，Android 16 / SDK 36，arm64-v8a，序列号 `40e91b6f`（USB，已断开待重连）。

## 1. 自动化构建（已完成，退出码 0）

| 命令 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 9 个项目全绿；仅 Node engine 警告（本机 v26.9.0 vs 要求 ^24.22.3） |
| `pnpm run test` | android-protocol 108、dsh-android-shell 38、dsh-sandbox-android 60、dsh-android-notifications 7、dsh-android-bridge 23，全部通过 |
| `pnpm --filter @dsh-instant/plugin-e2e-canary run build` + `pnpm pack` | 当前 `dsh-instant-plugin-e2e-canary-0.1.1-alpha.0.tgz` = 7652 B（含 SAF `mimeTypes`、`/canary/android/*` 探针与 `events` 路由；0.1.0 版本为 7150 B） |
| `node runtime-builder/pack-dsh.mjs --reuse-stage --rebuild` | zip 79.0 MiB / 29919 entries / 262.5 MiB；8 个 `@dsh-instant` 包 + `ajv-formats`、`android-protocol/schema` 已 stage |
| `gradlew --no-daemon :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug` | BUILD SUCCESSFUL；APK `android/app/build/outputs/apk/arm64/debug/app-arm64-debug.apk` = 175.1 MiB |
| `adb install -r` | Success |

桌面组合验证：`docs/tasks/06-dump-config.log`（55643 B，228 行）——无重复行、`office-kit` disabled、`session-query-sqlite.openAt = first-search`、`webserver` 绑定 `127.0.0.1:0`、`sandbox` 上游行已移除并换成 Android provider 行。

## 2. 黄金链路（真机，Web UI 驱动）

### 2.1 安装前
- 新装 APK 首次启动：运行时解包 `[install] extracted in 14895 ms`，宿主 `[state] running on 127.0.0.1:44689 pid 21676`，`[ipc] ready`。
- 启动日志无 `office-kit`；`session-query-sqlite` 未在启动时打开（首次会话搜索才打开）。
- Plugins 页面：官方内置插件列表/状态正常显示；`dsh-instant` 插件行（android/bridge/notifications/sandbox-shell）均为 active（`entries did not activate` 警告在修好 ajv/schema staging 后消失）。

### 2.2 动态安装第三方双面插件（本地 tgz）
- 通过 Plugins → 添加插件 → 选择添加插件方式 → 安装第三方插件 → 包名或地址填 `file:` 路径 `/data/data/dev.dshinstant.app/files/incoming/canary.tgz` → 安装。
- 结果：`已安装插件 @dsh-instant/plugin-e2e-canary`，版本 `0.1.0-alpha.0`，按钮 `立即启用`；点击后热激活。
- **HMR 证据**：安装与启用前后宿主进程均为 **pid 21676**（`adb shell ps -A | grep node`），无重启；`cordis.patch.yml` 未变，profile manifest 追加
  `"dependencies": {"@dsh-instant/plugin-e2e-canary": "file:/data/data/dev.dshinstant.app/files/incoming/canary.tgz"}`，
  `dsh.profile.bundles` 追加 `@dsh-instant/plugin-e2e-canary`；`pnpm-lock.yaml` 生成（665 B）。
- 左侧边栏出现 `E2E canary` 面板入口；面板正文渲染 `Sessions: 1`、`session-20b443bc-9c71-43e9-94b1-fc6336bd0bfd` 与 `Refresh stats` 按钮。
- 同源 `fetch('/canary/stats')` 返回 HTTP 200：
  `{"plugin":"plugin-e2e-canary","sessionCount":1,"sessions":[{"id":"session-20b443bc-…"}]}` —— 后端路由 + 上游 `ctx.sessions` 真实统计打通。
- `client.js` 更新后同一宿主进程内面板重新渲染（HMR 注入新 client half），无需重启。

### 2.3 热卸载与重装
- 插件详情页 `卸载` → 确认 `卸载`：`E2E canary` 面板入口消失，`/canary/stats` → 404，manifest 的 dependencies 与 bundle 条目清除，宿主 pid 仍 21676。
- 重新安装同一 tgz → 立即启用 → `/canary/stats` 恢复 200，面板恢复，宿主仍 21676。

### 2.4 安全模式恢复
- 人工破坏 `files/dsh-home/profiles/android/cordis.patch.yml`（写为 0 字节；`run-as` heredoc 因 `/data/local` 临时目录失败，但仍落成坏 overlay）。
- 强制停止 + 重启：本地加载页显示错误
  `Error: dsh: overlay …/cordis.patch.yml must be a top-level YAML array of loader patch entries`，
  页面出现 `安全模式恢复` 按钮；WebView 未白屏、App 未闪退。
- 点击恢复（`window.confirm=()=>true`）后日志：`[profile] recovered; backup=cordis.patch.yml.bak-1796495273473`；patch 文件恢复为模板 `[]`，备份文件存在（0 B，即被破坏内容）。
- 恢复后宿主以新 pid 24714 启动并 `running on 127.0.0.1:36587`，进入主界面。
- 说明：`sanitizeProfile` 的恢复语义是重置 bundles 列表（保留 dependencies），因此恢复后 canary 变为“已安装未启用”（`/canary/stats` 404），符合上游行为。

### 2.5 非 bundle 包回滚
- Plugins 安装 `is-odd`：对话框报错 `这个包没有声明组合包，无法作为插件安装：is-odd declares no dsh.bundle`。
- 回滚确认：`grep -c is-odd profiles/android/package.json` = 0；`profile/node_modules` 仅 `@dsh-instant`；宿主 pid 不变。

### 2.6 带 build script 的包拦截
- 自建 `@dsh-instant/plugin-build-probe@0.0.1`（合法 `dsh.bundle`，`postinstall` 写标记文件），打包为 `build-probe.tgz` 推入 `files/incoming/`。
- 安装后 UI 停在 `插件安装失败` / `有依赖的安装脚本需要你允许后才能继续` / `需要允许安装脚本` / `以下包声明了安装脚本，pnpm 默认不运行` / `@dsh-instant/plugin-build-probe@file:../../../incoming/build-probe.tgz`，提供 `允许这些脚本并重试`。
- 未点击允许：`postinstall-ran` 标记文件不存在，profile manifest 无变化，宿主 pid 不变 —— 未自动执行未知脚本。

## 3. 2026-12-06 补充实测（canary 0.1.1）

### 3.1 热停用开关（5.2-4，已通过）
- 插件详情页的 bundle 开关（aria-label `启用 @dsh-instant/plugin-e2e-canary`）点击后状态变为 `已关闭`；
  左侧 `E2E canary` 面板入口消失，`/canary/stats` → **404**，宿主进程 pid 不变（HMR 热生效）。
- 再点开关恢复 `运行中`，`/canary/stats` → 200，面板恢复，宿主仍不重启。
- 截图：`docs/tasks/screenshots/06-plugin-detail-before-disable.png`、`06-plugin-detail-disabled.png`、`06-canary-panel.png`。

### 3.2 刷新/升级路径（canary 0.1.0 → 0.1.1，已通过）
- 按上游约束“第三方插件升级需先卸载”：详情页 `卸载` → 确认（profile 回到 3 个 bundle，宿主 pid 不变）→ 重新 `添加插件` 安装新 tgz。
- 0.1.1 安装后在详情页显示 `当前版本 0.1.1-alpha.0`、`来源 file:/data/data/dev.dshinstant.app/files/incoming/canary11.tgz`，点 `立即启用` 后 `1 个 · 1 运行中`，路由恢复 200。
- 截图：`docs/tasks/screenshots/06-plugin-update-011.png`。

### 3.3 canary_echo 工具在聊天中调用
- 新会话（工作区 `default`，模型 DeepSeek-V4-Pro High）调用 `canary_echo(text="hello-canary")`，返回
  `hello-canary (sessions: 1)` —— 插件后端工具经 WebView 会话真实执行。

### 3.4 会话在恢复/重装后完好
- 恢复前创建的会话 `canary 与 bash 命令测试` 在安全模式恢复、canary 卸载/0.1.1 重装后仍出现在侧边栏并可打开；会话内消息（含审批记录与命令输出）保留。

### 3.5 仍未覆盖
- [ ] 5.2 第 2 步“真实 npm registry 安装”：需从公共 registry 安装一个声明 `dsh.bundle` 的纯 JS 社区包；当前只验证了本地 tgz 路径（Plugin Manager 支持 `file:` 与包名两种入口，网络路径依赖社区包可用性）。
- [x] 5.2 第 3 步 `canary_echo` 工具在聊天中调用。
- [x] 5.2 第 4 步“热停用”开关停用 canary（面板/路由立即消失、无报错、宿主不重启）。
- [x] 真机截图：安装前/安装后（面板+HMR）/停用/卸载后/升级后。
- [x] 刷新/升级路径（0.1.0 → 0.1.1，先卸载再安装）。
- [x] 会话日志在恢复后完好。


## 4. 复现命令

```powershell
# 打包运行时 + APK
node runtime-builder/pack-dsh.mjs --reuse-stage --rebuild
cd android; .\gradlew.bat --no-daemon :app:assembleArm64Debug
adb -s 40e91b6f install -r android\app\build\outputs\apk\arm64\debug\app-arm64-debug.apk

# canary 推入设备并安装（UI：插件 → 选择添加插件方式 → 安装第三方插件）
adb push examples\plugin-e2e-canary\dsh-instant-plugin-e2e-canary-0.1.1-alpha.0.tgz /data/local/tmp/canary.tgz
adb shell "run-as dev.dshinstant.app cp /data/local/tmp/canary.tgz files/incoming/canary.tgz"

# WebView CDP（自动化 UI）
adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof dev.dshinstant.app)
node runtime-builder\.work\cdp.mjs --list
```
