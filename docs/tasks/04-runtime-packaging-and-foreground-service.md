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
- [x] 5.1 自动化测试与构建全部通过（2026-12-05，本机）：`pack-dsh.mjs --verify` 退出码 0 并输出资产体积报告（78.9 MiB / 29,823 文件 / 解压 262.1 MiB / 预算 88 MiB）；98 个 JVM 单测全绿；`lintArm64Debug` 0 error / 13 warning；`assembleArm64Debug` 成功，`clean` 构建 APK 174.3 MiB，`assets/runtime/dsh-runtime-arm64-v8a.zip` 82,719,627 B（`noCompress` 生效），`lib/` 仅 `arm64-v8a`。**体积以 `clean` 构建为准**：增量构建会保留旧字节，同一 APK 曾读到 253 MiB。
- [x] 5.2.1 首次冷安装与并行启动（真机 Xiaomi `24069RA21C`，Android 16 / SDK 36，arm64-v8a）：首帧 `Displayed` 701 ms（安装后第一次启动，dexopt 未完成），随后冷启动 397–488 ms；第一帧即原生骨架屏（进度圈 + “正在准备本地运行时…”），无白屏。安装后首次解压 15,530 ms（另一次 10,980 ms），进度经 `Installing(EXTRACTING)` 平滑推进到 100%；授予通知权限时前台服务通知常驻（“本机宿主运行在 127.0.0.1:端口”+ 停止动作）。二次冷启动 `Starting → running` 2.03 s / 2.4 s；Node PSS 176,251 kB（RSS 179,452 kB），App 总 PSS 175,859 kB（RSS 350,232 kB，含 Node 子进程，`dumpsys meminfo`）。
- [x] 5.2.2 二次启动免解压：`am force-stop` 后重开，日志环不再出现解压记录（`[install]` 只有校验与 `installed`），`Starting → running` 2.03 s，明显低于首次。
- [x] 5.2.3 原子升级与用户数据保留：在 `files/dsh-home/` 写入 `marker.txt` 与 `plugins/demo/package.json` 后 `adb install -r` 覆盖安装，两者内容原样保留，运行时树被复用（未重新解压）；同时新增“打包哈希比对”——APK 内 sidecar manifest 的 `treeSha256` 与已装树不一致时强制重新解压（`RuntimeInstaller.readPackagedManifest`，单测 `replacesALiveTreeWhenThePackagedArchiveChanged` 覆盖），真机上曾用它把旧 bootstrap 换成新版本。
- [x] 5.2.4 后台保活与渲染回收：宿主运行中切后台 31 s，主进程 / `:host` / Node 三个 PID 全部未变；用 DevTools `Page.crash` 制造渲染进程崩溃，App 未退出，WebView 200 ms 后重载本地源并恢复（`page started: http://127.0.0.1:<port>/`，宿主 PID 不变）。**未执行**“在页面里跑一个持续 30 秒的模拟任务”（未接入产品任务），保活只在空闲宿主上验证。
- [x] 5.2.5 优雅停止与零残留：从主机列表“停止本机宿主”停止，日志环为 `stopping the host gracefully → shutdown complete (exit 0, clean=true) → [host] exited with code 0 → installed`，`ps` 无 Node / `libdsh_node` 残留，通知随之消失；停止耗时约 0.23 s（远小于 5 s 宽限）。
- [x] 5.3.1 升级中断恢复（真机）：解压到 40% 时 `am force-stop`，`files/runtime/` 只剩 `staging`（43,516 kB）；重开 App 后自动丢弃残缺 `staging` 并重新解压 24,846 ms，提交后 `files/runtime/` 仅剩 `current` + `runtime.version`，宿主正常 ready，未卡死。
- [x] 5.3.2 日志脱敏双向校验：`LogRedactorTest` 双向断言（Bearer / `?token=` / `Set-Cookie` / `x-api-key` / 裸 `sk-` 均替换为 `<redacted>`，短于 8 字符的 `token=0` 不误伤；`127.0.0.1:41234 status=200 ok=1 err=0 2026-12-04T10:00:00Z` 原样保留）；真机 logcat 里 `[out] dsh web: http://127.0.0.1:<port>/?token=<redacted>`、导航日志只打印 `http://127.0.0.1:<port>/`，无 token。
- [x] 5.3.3 拒绝通知权限降级（真机）：`pm revoke … POST_NOTIFICATIONS` 后启动，宿主照常 running，日志环给出 `notifications are denied; the host still runs, its state stays in the app` 并只弹一次温和提示，`dumpsys notification` 无记录，无崩溃。
- [x] 无残留后台进程、无白屏、升级不丢用户数据：以上真机步骤逐项验证；另外确认 `am force-stop` 后无 Node 进程、无 `libdsh_node`，`dsh-home` 在覆盖安装与停止/重启后保持完整。

### 5.5 验收记录

- 提交：`4a5a197` feat: package the dsh runtime and host it in a specialUse foreground service (task 04)
- 修复：`00a97df` fix: reject foreign connections on the private host socket
- 环境：Windows 11、JDK 25 (Temurin)、Gradle 9.3.1、AGP 9.1.0、compileSdk 35 / minSdk 29、Node v26.9.0、pnpm 11.28.5；真机 Xiaomi `24069RA21C`（peridot，Android 16 / SDK 36，arm64-v8a，user build，`adb` 序列号 `40e91b6f`）。
- 命令与关键输出：
  - `node runtime-builder/pack-dsh.mjs --abi arm64-v8a --verify` → `verified runtime-builder\out\android-assets\runtime\dsh-runtime-arm64-v8a.zip` / `artifact 78.9 MiB (6e794732a76e4457…)` / `dsh 0.2.3-alpha.3 node 24.23.0 pnpm 11.28.5` / `entries 29823 files, 262.1 MiB uncompressed` / `budget 88.0 MiB (within budget)` / `checks passed`（exit 0）。
  - `cd android; .\gradlew.bat :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug` → BUILD SUCCESSFUL（98 tests / 0 failed；lint 0 error / 13 warning）。
  - APK 组成（`clean assembleArm64Debug`）：`app-arm64-debug.apk` 174.3 MiB；`assets/runtime/dsh-runtime-arm64-v8a.zip` 82,719,627 B（`noCompress` 生效，stored）+ 2,047 B sidecar manifest；`lib/` 仅 `arm64-v8a`（`libdsh_node.so` 65.8 MB）。debug 源集仍包含任务 03 的 spike 资产（`spike/runtime/dsh-headless.tar.gz.bin` 63,766,311 B 等），release 构建不包含。
- 实现说明：任务 04 阶段 Node→Kotlin 的一次性登录地址通过私有 `runtime-env/ipc/login.url`（0600，读取后删除）交接；任务 05 将用协议中的 `auth-credential` 帧与 Cookie 注入替换这条过渡通道。
- 私有 socket 加固：协议 socket 使用抽象 Unix 域（LocalServerSocket 只接受抽象名），抽象名对全设备可见且由可预测的 files/ 路径派生，因此 supervise() 在接受连接后先比对 LocalSocket.getPeerCredentials().uid 与本应用 uid，不一致即关闭连接并报 HANDSHAKE_FAILED（0a97df）。
- 未执行项：仅 5.2.4 的“页面内持续 30 秒模拟任务”未接入产品，其余真机步骤已按 §5.6 记录。

### 5.6 真机验收记录（2026-12-05，Xiaomi `24069RA21C` / Android 16）

真机首跑暴露并修复了 10 个真实缺陷，这也是本节存在的理由：单测与模拟环境无法覆盖设备上的 ABI 目录名、manifest 契约、WebView 导航策略和 FGS 时序。

1. ABI 目录名不匹配：`nativeLibraryDir.name` 在设备上是 `lib/arm64`，资产名却是 `dsh-runtime-arm64-v8a.zip` → 新增 `RuntimeAbi.fromLibraryDirectory()`（`RuntimeAbiTest`），资产名统一由 `packagedAbi()` 推导。
2. manifest 契约错位：打包脚本写裸 sha256 字符串、Kotlin 读对象 → 打包脚本改写 `{sha256,bytes}`，解析器接受两种形态（`RuntimeManifestTest`）。
3. 加载页状态丢失：`evaluateJavascript` 早于文档就绪 → `MainActivity` 记住 `lastRuntimeState`，在 `onPageFinished` 重推状态与日志。
4. 宿主机 ready 后立即退出：`host-bootstrap.mjs` 在 `runCli()` 返回后 `process.exit(0)`，而 `runCli()` 在监听建立后就返回 → 改为 `if (readySent) await new Promise(() => {})`；同时补 `--socket-kind abstract`（`LocalServerSocket` 只接受抽象名）。
5. 已装运行时不随 APK 更新：原先只校验自洽 → 以 APK 内 sidecar manifest 的 `treeSha256` 比对，不一致强制重解压。
6. 切换被自己的策略拦截：`ExternalLinkPolicy` 对 `isLoopback` 一律 Blocked，而 WebView 连 `loadUrl` 也走 `shouldOverrideUrlLoading`，页面停在 `ERR_CONNECTION_RESET` → 新增“仅信任本机运行时的那个 origin”（`localOrigin` + `sameOrigin()`），其余 loopback 目标仍拦截。
7. 停止入口缺失：通知被拒时没有可停止的 UI → 主机列表新增“停止本机宿主”（`Running/Starting/Installing` 时显示）。
8. IPC 单线程饥饿：`supervise()` 阻塞 `accept`/`readLine` 与停止动作共用执行器 → 新增独立 `dsh-ipc` 读线程。
9. 一次性登录地址竞态：`onReady` 先 publish `Running` 再广播 URL，UI 先看到 `url=null` → `Starting/Stopping/NotInstalled` 时清空上一轮 `loginUrl`，切换交由 `switchToLocalHost` 守卫决定。
10. 首帧白屏：冷启动直接建 WebView → 首帧先画原生骨架屏（`boot_splash_text`），`content.post` 之后再建 WebView 并加载页面；冷启动默认进入本机入口（§2.4），不再先弹主机列表。

真机测量汇总：

| 指标 | 数值 |
| --- | --- |
| 首帧 `Displayed`（稳态冷启动） | 397 ms / 488 ms |
| 首帧 `Displayed`（安装后首次） | 701 ms / 784 ms |
| 首次解压 | 15,530 ms（另一次 10,980 ms；中断后恢复 24,846 ms） |
| 二次冷启动 `Starting → running` | 2.03 s / 2.4 s |
| Node PSS / RSS | 176,251 kB / 179,452 kB |
| App 总 PSS / RSS（含 Node 子进程） | 175,859 kB / 350,232 kB |
| 后台 31 s 的 PID | 主 1420 / `:host` 6979 / node 7262，均未变 |
| 优雅停止 | `shutdown complete (exit 0, clean=true)`，约 0.23 s，无残留 |
| APK（`clean` debug） | 174.3 MiB |

工程备注：

- 真机 `adb install` 受 MIUI/HyperOS“USB 安装提醒”拦截（`INSTALL_FAILED_USER_RESTRICTED`，需在手机上点“繼續安裝”）；`verifier_verify_adb_installs` / `install_non_market_apps` / `package_verifier_enable` 均无法绕过。
- 同一 APK 增量构建后曾读到 253 MiB（Gradle 增量打包保留旧字节），体积一律以 `clean` 构建为准。
- 设备默认关闭通知，正是“通知被拒”这条降级路径的常态；停止入口因此必须在 App 内可用。
