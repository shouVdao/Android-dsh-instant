# 任务 09：内置远程主机插件 `dsh-android-remote-hosts`、多传输 Seam 与 `android-client` 精简 Profile（S8）

- **开发顺序**：第 9 步
- **前置依赖**：任务 02（壳层主机切换入口）、任务 06（`android` profile 与插件加载）、任务 08（`ctx.android.camera.scanQr`）
- **复杂度**：**高**（跨端主机注册表同步、零本地 Node 直连分支、`127.0.1.x` 多回环 IP 隔离验证、SSH 隧道生命周期与断网重连、防跨主机串数据）
- **推荐模型**：**顶级强推理模型**
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：第 6 节、D5 与风险 S8）；参考上游 [`packages/client/remote-connection/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/client/remote-connection/README.md) 与 `C:\dsh go\dsh go审计-摘要.md`（A-06、A-13）

---

## 1. 任务目标

以内置 Cordis 插件形式交付完整的**远程主机**体验，远端电脑运行原版 `dsh web` 无需安装任何插件：
1. 实现内置插件 `@dsh-instant/dsh-android-remote-hosts`（含 Host 半主机列表/传输调度 + Client 半管理与扫码配对页面）及可插拔传输接缝 `ctx.remoteTransport`；
2. 内置两种传输方式：
   - **`direct`**（局域网/公网 URL）：WebView 直连远端 origin，**不经过本机代理、且从桌面/壳层直接切入时免启动本机 Node**；
   - **`ssh-tunnel`**：复用上游 SSH 能力建立本地端口转发，并为每台隧道主机分配**独立的 `127.0.1.x` 回环 IP**（隔离 origin 与 Cookie，验收 S8）；
3. 新增精简 **`android-client` profile**（仅加载 `webserver`、`connection`、`dsh-android-auth`、`dsh-android-bridge`、`dsh-android-remote-hosts` 与插件管理，**不加载 Agent 循环与工具集**），供只用手机连隧道远程主机的用户降低内存与耗电；
4. 与任务 02 的 Kotlin 壳层主机切换入口双向同步，确保从任何远程主机均可一键切回本机或其他主机。

## 2. 核心设计要求

### 2.1 可插拔传输 Seam（`packages/dsh-remote-transport/`）
- Service Definition：`ctx.remoteTransport`，支持任意第三方插件注册新传输协议（如未来的 `relay` / `WebRTC` / Tailscale 插件）：
  - `register(kind, provider)` 返回 disposer；
  - `provider.open(hostConfig, signal)` → 返回 `{ url: string, origin: string, close(): Promise<void> }`；
  - 对需要本地监听的传输，提供统一的 **确定性回环 IP 分配器**：按 `hostId` 映射到 `127.0.1.1`～`127.0.254.254`（严禁使用 `127.0.0.1`，确保与本机 Host 彻底隔离）；
  - **禁止子路径前缀反向代理**（既避免上游路径改写复杂度，又根除 A-06 `/../` 路径穿越）。

### 2.2 两种内置传输 Provider
1. **`direct`**：
   - 校验目标为合法 `http(s)://` origin（拒绝 `file://`、拒绝未授权本机回环伪装），直接把远端 origin 交给 WebView 访问；
   - Kotlin 壳层持久化一份只含元数据（无 token/cookie）的主机索引镜像：若用户启动 App 时上次使用的是 `direct` 主机（或通过快捷方式直达某 `direct` 主机），**跳过拉起本机 Node 进程**，WebView 直接秒开远端页面（用户需要管理/新增隧道主机或切回本机模式时再按需启动本机 Node）。
2. **`ssh-tunnel`**：
   - 支持 SSH 主机、端口、用户名、私钥/密码认证（私钥仅保存在 Android Keystore / Host 加密凭据存储中，严禁明文落盘在 `hosts.json`）与远端 `dsh web` 端口（默认 `127.0.0.1:3080`）；
   - 建立本地 TCP 端口转发绑定到分配好的 `127.0.1.x:<随机端口>` → 远端 `127.0.0.1:<remotePort>`；
   - 隧道进程与网络变化联动：Wi-Fi/5G 切换断开后自动重建隧道并通知壳层重连，保持相同的 `127.0.1.x`（可选固定每台主机的稳定端口，使 WebView 保留该隧道主机的已签发 Cookie 与 `localStorage`）。
   - 注意上游 `remote-connection` 行为：远端监听回环地址时不提供 QR 码，但提供可复用的 Token 登录链接与设备配对请求——UI 需自然支持这两种登录方式。

### 2.3 内置插件 `dsh-android-remote-hosts`（Host + Client）
- **Client 半（标准 `dsh.client` 插件）**：
  - 在侧边栏注册「远程主机」面板（`sidebar.panellist` + `main`）；
  - 添加主机向导：
    1. **扫一扫（QR 登录）**：调用 `ctx.android.camera.scanQr()` 读取上游电脑 `Settings → Remote connection` 生成的 `?login=qr#<256bit>` 二维码，解析出干净 origin 后通知壳层切入并一次性完成上游登录交换（绝不落盘或打印 fragment 凭据）；
    2. **粘贴链接 / 手动输入 URL**；
    3. **设备配对**：输入远端干净地址直接进入上游匿名配对页，用户在电脑端点批准即可；
    4. **SSH 隧道配置**：选择 SSH 密钥/参数、测试连通性并启动隧道。
- **与 Kotlin 壳层同步**：主机列表增删改后通过 `ctx.android` 同步元数据给 Kotlin 壳层主机切换器；从壳层切换主机时，先检查对应传输状态（`direct` 直接切、`ssh-tunnel` 确保隧道打开、`local` 确保 `android` Host 启动）。

### 2.4 精简 `android-client` Profile
- 在 `packages/bundle-android-client/` 定义精简 bundle 与 profile 模板：不引入 `dsh-base` 里的 Agent 循环、工具集、SQLite 检索和 LLM 适配器，只保留最小 Web 容器 + 认证 + `ctx.android` + `dsh-android-remote-hosts` + 插件管理（允许用户为客户端模式安装新的传输插件，如未来的 relay/WebRTC）。

## 3. 禁止事项
- 不得把远端 `dsh web` 的登录 Cookie、Token 或 SSH 私钥写入 `hosts.json` 或日志。
- 不得要求被连接的电脑安装手机端插件。
- 不得让两台隧道主机共用 `127.0.0.1` 导致 Cookie 跨端口串台。

## 4. 产出物清单
- `packages/dsh-remote-transport/`（`ctx.remoteTransport` Seam + `127.0.1.x` 分配器 + 单测）
- `packages/dsh-android-remote-hosts/`（Host + Client 插件、`direct` 与 `ssh-tunnel` 内置 Provider + 单测）
- `packages/bundle-android-client/`（精简 `android-client` profile）
- Kotlin 侧：壳层主机切换器与插件列表同步、`direct` 主机免启动本机 Node 的冷启动直达路径、Android Keystore SSH 私钥托管

---

## 5. 验收步骤

### 5.1 自动化测试与构建（退出码必须为 0）
```powershell
pnpm run typecheck
pnpm run test
cd android
.\gradlew.bat :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug
```
单测必须覆盖：
1. `127.0.1.x` 分配器确定性、碰撞处理与永不分配 `127.0.0.1`；
2. 第三方自定义传输插件注册到 `ctx.remoteTransport` 并卸载后正确清理（证实传输本身也是插件）；
3. `android-client` profile `--dump-config` 确认未挂载 `agent-loop`、`tool-bash`、`session-query-sqlite` 等重型行；
4. QR 链接解析剥离敏感 fragment 后再写入主机元数据，持久化数据中不含 token/fragment/cookie。

### 5.2 真机端到端验收（S8，至少在 1 台以上不同品牌/Android 版本真机测试）
1. **直连 QR 扫码登录**：在局域网电脑原版 `dsh web` 的 `Settings → Remote connection` 生成一次性二维码 → 手机端打开「远程主机」点扫码 → 自动完成登录并进入电脑的 `dsh web` 界面；确认电脑端未安装任何手机专用插件且 390px 布局、安全区、返回键均正常。
2. **直连免起本机 Node 验收**：切到上述直连主机后彻底强杀 App 再重开 → 确认直接进入该直连远程主机，且 `adb shell ps -ef | grep libdsh_node` 返回 **0 个本机 Node 进程**（验证零本机 Node 内存与秒开）。
3. **壳层不死胡同验收**：停留在远程主机页面时，通过 Kotlin 壳层主机切换入口，顺畅切回「本机引擎」或另一台远程主机。
4. **SSH 隧道 + S8 多回环 IP 隔离验收**：
   - 在电脑端仅监听回环地址启动两个独立 `dsh web` 实例（如 `127.0.0.1:3081` 与 `127.0.0.1:3082`）；
   - 在手机上分别为两者建立 `ssh-tunnel` 主机 A 与主机 B，确认本地分别绑定不同回环 IP（如 `127.0.1.1` 与 `127.0.1.2`）；
   - 分别登录 A 与 B，在 A 修改主题/新建会话，切到 B 再切回 A：确认 **Cookie、登录态、会话列表与 `localStorage` 100% 隔离不串台**（彻底杜绝 dsh go A-13）；
   - 验证在两台不同品牌或系统版本的真机上 `127.0.1.x` 绑定均成功（若某 ROM 存在内核限制，立刻按文档第 7 节 S8 兜底方案记录并评审）。
5. **`android-client` 内存基线验收**：切至 `android-client` 模式跑一条 SSH 隧道，用 `adb shell dumpsys meminfo` 记录 Node PSS 内存，确认明显低于完整 `android` profile。

### 5.3 安全与异常反向验收
1. **SSH 断网恢复**：保持 SSH 隧道连接，断开手机 Wi-Fi 10 秒再恢复（或切 5G），确认隧道自动重连或一键重连恢复，不留僵尸 TCP 连接。
2. **凭据不泄露检查**：完成 QR 登录与 SSH 隧道配置后，全面检查 App 私有目录下 `hosts.json`、`shared_prefs/` 及 `adb logcat`，搜索 QR fragment、token、cookie 与 SSH 私钥内容，结果必须为 **0 命中**。
3. **过期/已消费 QR 码处理**：重复扫描一个已使用过的 QR 码，确认给出清晰的失败提示而不崩溃、不覆盖已有正常主机记录。

### 5.4 通过判定标准
- [ ] 5.1～5.3 全部通过，附 S8 真机验证记录（品牌、Android 版本、`127.0.1.x` 隔离结果）与零本地 Node 进程证据。
- [ ] 远端原版 `dsh web` 全程零修改、零额外部署。
