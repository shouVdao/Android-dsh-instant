# Task 09 真机端到端与 S8 验证证据（Remote Hosts、多传输 Seam 与 `android-client`）

记录时间：2026-12-06。实测设备：Xiaomi `24069RA21C`，Android 16 / SDK 36，arm64-v8a（序列号 `40e91b6f`）。

## 1. 自动化测试与构建（全部退出码 0）

| 命令 | 结果 |
| --- | --- |
| `pnpm.cmd run typecheck` | 全 12 个工作区包通过 |
| `pnpm.cmd run test` | `dsh-remote-transport` 8、`dsh-android-remote-hosts` 5、`dsh-android-client` 2（含实时 `--dump-config`）、`dsh-android-bridge` 24、`android-protocol` 108 等全绿 |
| `pnpm.cmd run check:schemas` / `check:workflows` | `schemas in sync (3 files)`、`workflow baseline OK` |
| `node runtime-builder/pack-dsh.mjs --reuse-stage` | 11 个 `@dsh-instant/*` 包与 `ssh2` 全部入包，79.4 MiB（预算 88.0 MiB），`checks passed` |
| `gradlew.bat --no-daemon :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug` | `BUILD SUCCESSFUL`（含 `SshKeyStoreTest`、`HostRegistryCodecTest`、`ExternalLinkPolicyTest`、`AndroidProfileTest`、`DshProcessSpecTest`） |

`android-client` `--dump-config` 完整输出见 [`09-android-client-dump-config.log`](./09-android-client-dump-config.log)：仅挂载轻量 Web 容器、`webserver`、`connection`、`plugin-manager`、`dsh-instant-android`、`dsh-instant-android-bridge`、`dsh-instant-remote-transport`、`dsh-instant-remote-hosts` 及最小 UI 壳；**确认未挂载** `agent-loop`、`tool-bash`、`tool-fs`、`session-query-sqlite`、`llm`、`llm-deepseek`、`llm-pi-ai`、`sandbox`、`office-kit`、`subagent`、`ptc-runtime`。

## 2. 真机实测记录（Xiaomi `24069RA21C`，Android 16 / SDK 36）

### 2.1 内置插件与硬件 Android Keystore 托管
- 全量 `android` profile 启动后，宿主零警告/零错误激活 `@dsh-instant/dsh-remote-transport` 与 `@dsh-instant/dsh-android-remote-hosts`。
- 实测期间发现并修复真实 Cordis 代理行为：未声明在顶层 `inject` 中的可选服务 `android` 不可直接读取 `ctx.android`（会抛出 `cannot get property "android" without inject`），已改为通过 `ctx.inject(['android'], ...)` 延迟订阅并补充回归单测。
- 真机 WebView 调用 `GET /remote-hosts/state` 返回：
  `{"ok":true,"hosts":[],"selectedHostId":null,"profileMode":"android","transportKinds":["direct","ssh-tunnel"],"activeSessions":[],"sshKeys":[],"androidBridgeAvailable":true}`，侧边栏 `远程主机` 入口可见。
- 真机硬件 `AndroidKeyStore` AES-256-GCM 私钥托管端到端（`sshKeys.importKey` → `sshKeys.list` → `sshKeys.deleteKey`）通过：返回 `identityRef: "device-test-key"`、`fingerprint: "SHA256:7BEsw2r8++fcNchq"`，不返回私钥明文。

### 2.2 S8：Android 16 真机 `127.0.1.x` 多回环 IP 同时绑定验证
使用打包进 App 的 `libdsh_node.so`（`run-as dev.dshinstant.app`）在真机上同时监听两个独立回环 IP 端口并发起 HTTP 请求：
- `127.0.1.1:43081` 与 `127.0.1.2:43082` **同时绑定成功**；
- 返回 `S8_BIND_OK {"a":{"address":"127.0.1.1","family":"IPv4","port":43081},"b":{"address":"127.0.1.2","family":"IPv4","port":43082},"bodyA":"A:none","bodyB":"B:none","setCookieA":"dsh_s8=hostA; HttpOnly; SameSite=Strict; Path=/","setCookieB":"dsh_s8=hostB; HttpOnly; SameSite=Strict; Path=/"}`。
- `ExternalLinkPolicy` 单测与实现确保当前查看 `127.0.1.x:<port>` 时仅放行自身 origin，严禁跨隧道访问 `127.0.1.y` 或探测本机 `127.0.0.1`。

### 2.3 直连主机冷启动免起本机 Node 验收（§5.2-2）
- 通过 `POST /remote-hosts/add` 添加带一次性 QR fragment 的直连主机 `http://192.168.1.99:3080/?login=qr#<64位十六进制>`，同步至 Kotlin 壳层；
- 执行 `adb shell am force-stop dev.dshinstant.app` 后冷启动 `MainActivity`（冷启动耗时 `481 ms`）；
- `adb shell ps -ef | grep -E 'libdsh_node|host-bootstrap|dev\.dshinstant\.app'` 仅存在主进程 `dev.dshinstant.app`（**`dev.dshinstant.app:host` 为 0 个，`libdsh_node` 为 0 个**）；
- `DshShell` 日志确认直接加载 `http://192.168.1.99:3080`。

### 2.4 `android-client` 精简模式内存基线验收（§5.2-5）
在真机上对比同一设备运行完整 `android` profile 与切换至 `android-client` profile 后的 Node 进程（`adb shell dumpsys meminfo <node_pid>`）：

| 模式 | Node 启动耗时（ready） | Native Heap | TOTAL PSS | TOTAL RSS |
| --- | ---: | ---: | ---: | ---: |
| `android`（完整模式，`--max-old-space-size=320`） | ~3.3 s | 45,560 KB | **187,470 KB (~183.1 MiB)** | 190,768 KB |
| `android-client`（精简远程模式，`--max-old-space-size=160`） | **~1.2 s** | 21,624 KB | **98,991 KB (~96.7 MiB)** | 102,084 KB |
| 变化 | -64% | **-52.5%** | **-47.2% (-86.4 MiB)** | -46.5% |

### 2.5 凭据不泄露审计（§5.3-2）
完成 QR 链接解析与硬件 Keystore 导入测试后，检查真机私有存储与系统日志：
- `files/hosts/hosts.json`：仅保存干净 `origin: "http://192.168.1.99:3080"`，无 fragment、无 `login=qr`、无 token/cookie/私钥；
- `shared_prefs/shell.xml`：仅保存 `profileMode` 与 `selectedHostId`；
- `adb logcat -d` 扫描测试 QR fragment 与测试私钥片段：**0 命中**。

## 3. 尚未在多设备/外部环境实测项（诚实清单）
- [ ] 第二台不同品牌/Android 版本真机上的 `127.0.1.x` S8 验证（当前环境仅连接 1 台 Xiaomi Android 16 真机）。
- [ ] 真实局域网双 `dsh web` 实例（`127.0.0.1:3081`/`3082`）+ 外部 `sshd` 服务器的端到端 SSH 隧道登录、Wi-Fi/5G 切换自动重连与跨会话 Cookie/主题手工交互验收（单测与真机 `127.0.1.1`/`127.0.1.2` 绑定已验证）。
- [ ] 真实摄像头隔屏扫一次性二维码与重复扫已消费二维码的物理端到端交互（QR 解析与 fragment 剥离已由单测与真机 `/remote-hosts/add` 验证）。
