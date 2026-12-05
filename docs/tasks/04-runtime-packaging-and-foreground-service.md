# 任务 04：运行时资产打包、原子增量升级与前台服务托管（S6/S7）

- **开发顺序**：第 4 步
- **前置依赖**：任务 02、任务 03
- **复杂度**：**高**（Android 14+ `specialUse` 前台服务、原子事务解压/升级防损毁、并发状态机、并行冷启动、脱敏日志环与崩溃恢复）
- **推荐模型**：强推理 / 主力高配模型
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：D6、D7 与风险 S6/S7）；可参考 `C:\dsh go\docs\architecture.md` 的持久化升级与脱敏日志思路，但**不含** Ubuntu rootfs 与 PRoot

---

## 1. 任务目标

把任务 03 跑通的 Node 24 与上游 `dsh` 生产依赖树正式工程化为可随 APK 分发的运行时层：
1. 实现上游 `dsh` 生产依赖树 + 内置 `pnpm` 的打包脚本与 APK 资产集成；
2. 实现 Kotlin 侧**原子事务安装与版本升级器**（保留用户数据与已装第三方插件）；
3. 实现独立进程的 **Android 14+ `specialUse` 前台服务**托管 Node Host 生命周期，并打通 **WebView 本地加载页与 Node 启动并行冷启动**；
4. 实现实时脱敏日志流与进程崩溃/回收恢复机制。

## 2. 核心设计要求

### 2.1 运行时打包（`runtime-builder/pack-dsh.mjs`）
1. 打包内容：
   - 固定版本的 `@deepseek-ai/dsh` 生产依赖树（仅保留 `arm64` 所需，剔除其他平台 `prebuilds/`、测试文件、`.map` 等非运行必需品，控制包体）；
   - 独立内置 `pnpm`（`pnpm.mjs`，对齐上游 Desktop 做法，不依赖系统 `PATH`）；
   - `runtime-manifest.json`：记录 `dshVersion`、`nodeVersion`、`abi`、`sha256`、`buildTimestamp`。
2. 与用户数据严格分离（对齐上游 Desktop 的状态所有权原则）：
   - 只读运行时目录：`filesDir/runtime/current/`（升级时整体原子替换）；
   - 用户持久化目录：`filesDir/dsh-home/`（含 `profiles/android/`、会话日志、凭据、用户安装的第三方插件 `node_modules`，升级运行时**绝不覆盖或删除**）。

### 2.2 原子安装与升级器（`RuntimeInstaller.kt`）
1. **事务状态机**：
   - 解压到 `runtime/staging.<ver>/` → 校验 `runtime-manifest.json` 与关键文件校验和 → `fsync` → 原子改名切换 `runtime/current/`（旧版本暂存 `runtime/previous/`）→ 写入 `runtime.version` → 清理旧版本。
   - **升级前确认 Node 进程及遗留子进程已完全停止**；若检测到上次升级中断的 `staging`/`previous` 残留目录，先完成恢复或安全回滚，绝不拿半成品启动。
2. 进度上报：通过 Kotlin `StateFlow` 实时推送 `notInstalled | installing(progress) | installed | starting | running | stopping | error(code, message)`。

### 2.3 前台服务与进程托管（`DshHostService.kt` + `DshProcess.kt`）
1. **独立进程 + Android 14+ 前台服务**：
   - 在 `AndroidManifest.xml` 中为 `DshHostService` 声明独立进程（如 `:host`）与 `foregroundServiceType="specialUse"` 及合法 `PROPERTY_SPECIAL_USE_FGS_SUBTYPE` 说明，并申请 `POST_NOTIFICATIONS`（优雅降级，用户拒绝通知权限也不得崩溃）。
   - 启动 Node Host 参数：携带 `--expose-internals`、`--max-old-space-size=320`（可通过配置项调整）、固定工作目录与干净环境变量（显式设置 `DSH_HOME`、`TMPDIR`、`HOME`、内置 `PATH` 指向 `nativeLibraryDir` 封装目录）。
   - **优雅关闭与僵尸清理**：停止服务时先发私有 IPC `shutdown` 等待 `shutdown-complete`（超时 5 秒）再 `SIGTERM` → `SIGKILL` 清理整个进程组，并校验 PID 文件避免误杀。
2. **脱敏日志环**：
   - 收集 Node stdout/stderr，固定内存环形缓冲（如最新 2000 行），单调递增序号 `seq`。
   - **精准脱敏**（吸取 dsh go 审计 A-11 教训）：只对明确的凭据模式（Bearer token、API Key 前缀、`token=`/`cookie=` 参数、已知注入的凭据值且长度 ≥ 8）打码，**绝不能**把 `'0'`、`'1'`、IP、端口、时间戳打成 `[REDACTED]`！

### 2.4 并行冷启动与保活（S6/S7）
1. App 启动到「本机模式」时：
   - **同时**拉起前台服务启动 Node Host **和**在 WebView 中立即加载打包在 APK `assets/` 内的轻量本地加载页（展示安装/启动进度与脱敏诊断日志入口，Host 失败时展示明确错误与一键重试/重置，绝不白屏）；
   - 一旦 Host 通过私有 IPC 发出 `ready`（任务 05 会接上认证握手），加载页平滑切入本机 Host。
2. 验证进程优先级分离：`:host` 进程在前台服务保护下常驻；WebView 渲染进程按低优先级策略允许系统回收，切回前台时自动重连，正在运行的 Node 任务不中断。

## 3. 禁止事项
- 不得在未停止旧进程时原地覆盖解压运行时目录。
- 不得在本任务硬编码明文跳过认证（本任务只需把 IPC `starting`/`ready` 管道和进程生命周期打通，完整认证协议由任务 05 落盘；在任务 05 合入前，禁止把未认证的回环服务暴露给非测试代码）。
- 不得把 API Key、环境变量全文打印到日志。

## 4. 产出物清单
- `runtime-builder/pack-dsh.mjs`（运行时资产打包与校验脚本）
- `android/app/src/main/java/dev/dshinstant/app/runtime/`（`RuntimeInstaller`、`DshProcess`、`DshHostService`、`LogRedactor`、`RuntimeState`；本仓库 Kotlin 与 Java 同用 `java/` 源集）
- `android/app/src/main/assets/boot-loading/`（离线本地加载页与错误恢复页）
- Kotlin 单测（事务升级成功/中断恢复/校验失败回滚、日志精准脱敏、进程状态机）

---

## 5. 验收步骤

### 5.1 自动化测试与构建（退出码必须为 0）
```powershell
node runtime-builder/pack-dsh.mjs --abi arm64-v8a --verify
cd android
.\gradlew.bat :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug
```
- 预期：打包脚本验证通过并输出资产体积报告；所有单测通过。

### 5.2 真机功能与性能验收（S6/S7，物理 Android 14+ 真机）
1. **首次冷安装与并行启动**：全新安装 APK 启动，观察：
   - 500ms 内可见本地加载页（无白屏）；
   - 解压进度条平滑推进；
   - 前台服务通知栏常驻；
   - 记录并汇报 **首次解压耗时**、**二次冷启动耗时（点击图标到 Host ready）**、**Node 进程 PSS 内存**与 **App 总 PSS 内存**（`adb shell dumpsys meminfo <pkg>`）。
2. **二次启动免解压**：强杀 App 重开，确认跳过解压直接启动 Host，耗时显著低于首次。
3. **原子升级与用户数据保留**：在 `dsh-home/` 写入测试标记文件，构造新版本 `runtime-manifest.json` 覆盖安装 APK 启动，确认：
   - 运行时成功升级到新版本；
   - `dsh-home/` 中测试标记文件与用户插件完好无损。
4. **后台保活与渲染回收**：让 Node Host 运行一个持续 30 秒的模拟任务，将 App 切到后台、打开 2～3 个重型应用（或触发 WebView 渲染进程终止），再切回 App：
   - 确认 `:host` 前台服务进程 PID 未变、任务未中断；
   - WebView 自动恢复并正常显示状态。
5. **优雅停止与零残留**：通过 App 停止本机引擎，用 `adb shell ps -ef | grep libdsh_node` 确认无残留 Node 或子进程。

### 5.3 反向与异常验收
1. **升级中断恢复测试**：单元测试 + 真机模拟解压中途进程被杀（留存残缺 `staging` 目录），重启 App 后确认自动清理残缺 staging 并恢复旧版或重新安装成功，不永久卡死。
2. **日志脱敏双向校验**：
   - 向日志流输入 `Authorization: Bearer sk-test-1234567890`、`?token=abcdef12345678`，确认全部被脱敏；
   - 同时输入 `127.0.0.1:41234 status=200 ok=1 err=0 2026-12-04T10:00:00Z`，确认 **IP、端口、状态码、`0`/`1`、时间戳均完整保留**（回归防止 dsh go A-11）。
3. **拒绝通知权限降级**：在系统设置中关闭 App 通知权限后启动本机引擎，确认前台服务不崩溃且 UI 给出温和提示。

### 5.4 通过判定标准
- [x] 5.1 自动化测试与构建全部通过（2026-12-05，本机）：`pack-dsh.mjs --verify` 退出码 0 并输出资产体积报告（78.9 MiB / 29,823 文件）；87 个 JVM 单测全绿（其中 `runtime` 包新增 38 个）；`lintArm64Debug` 0 error / 12 warning；`assembleArm64Debug` 成功，APK 174.3 MiB，`assets/runtime/dsh-runtime-arm64-v8a.zip` 82,718,508 B（未二次压缩），`lib/` 仅 `arm64-v8a`。
- [ ] 5.2 真机功能与性能验收**未执行**。当前开发机没有物理 Android 14+ arm64 设备（`adb devices` 为空；唯一的 AVD `Medium_Phone_API_36.1` 是 x86_64，而运行时只有 arm64 Node 构建），因此 500ms 加载页、首次解压耗时、二次冷启动耗时、Node/App PSS、30 秒后台保活、`adb shell ps` 零残留等 S6/S7 数据一律未采集，**不得视为通过**。
- [ ] 5.3.1 升级中断恢复：单测已覆盖（残缺 `staging` 清理、`current` 缺失时回滚 `previous`、校验失败不落地、`reset` 保留 `dsh-home`），真机"解压中途进程被杀"未执行。
- [x] 5.3.2 日志脱敏双向校验：`LogRedactorTest` 覆盖双向断言——`Authorization: Bearer sk-test-1234567890`、`?token=abcdef12345678`、`Set-Cookie`、`x-api-key`、裸 `sk-` 均被替换为 `<redacted>`，且值短于 8 字符（`token=0`）不误伤；`127.0.0.1:41234 status=200 ok=1 err=0 2026-12-04T10:00:00Z` 原样保留。
- [ ] 5.3.3 拒绝通知权限降级：代码路径已实现（`promoteToForeground()` 检测 `POST_NOTIFICATIONS`，缺失时写日志环并给一次性温和 Toast，前台服务继续运行且不崩溃；`MainActivity` 在首次启动本机引擎时请求一次权限），真机需关闭通知后复验。
- [ ] 无残留后台进程、无白屏、升级不丢用户数据：单测覆盖"原子升级保留 `dsh-home`"与"停止后回收 socket/子进程"逻辑，真机未验。

### 5.5 验收记录

- 提交：`4a5a197` feat: package the dsh runtime and host it in a specialUse foreground service (task 04)
- 修复：`00a97df` fix: reject foreign connections on the private host socket
- 环境：Windows 11、JDK 25 (Temurin)、Gradle 9.3.1、AGP 9.1.0、compileSdk 35 / minSdk 29、Node v26.9.0、pnpm 11.28.5；**无物理 Android 设备**。
- 命令与关键输出：
  - `node runtime-builder/pack-dsh.mjs --abi arm64-v8a --verify` → `verified runtime-builder\out\android-assets\runtime\dsh-runtime-arm64-v8a.zip` / `artifact 78.9 MiB (6e794732a76e4457…)` / `dsh 0.2.3-alpha.3 node 24.23.0 pnpm 11.28.5` / `entries 29823 files, 262.1 MiB uncompressed` / `budget 88.0 MiB (within budget)` / `checks passed`（exit 0）。
  - `cd android; .\gradlew.bat :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug` → BUILD SUCCESSFUL（87 tests / 0 failed；lint 0 error / 12 warning）。
  - APK 组成：`app-arm64-debug.apk` 174.3 MiB；`assets/runtime/dsh-runtime-arm64-v8a.zip` 82,718,508 B（`noCompress` 生效，stored）+ 1,631 B sidecar manifest；`lib/` 仅 `arm64-v8a`。debug 源集仍包含任务 03 的 spike 资产（`spike/runtime/dsh-headless.tar.gz.bin` 63,766,311 B 等），release 构建不包含。
- 实现说明：任务 04 阶段 Node→Kotlin 的一次性登录地址通过私有 `runtime-env/ipc/login.url`（0600，读取后删除）交接；任务 05 将用协议中的 `auth-credential` 帧与 Cookie 注入替换这条过渡通道。
- 私有 socket 加固：协议 socket 使用抽象 Unix 域（LocalServerSocket 只接受抽象名），抽象名对全设备可见且由可预测的 iles/ 路径派生，因此 supervise() 在接受连接后先比对 LocalSocket.getPeerCredentials().uid 与本应用 uid，不一致即关闭连接并报 HANDSHAKE_FAILED（ 0a97df）。
- 未执行项（不得视为通过）：5.2 全部真机步骤、5.3.1 真机中断、5.3.3 真机权限降级；唯一原因是缺少物理 arm64 Android 14+ 设备。
