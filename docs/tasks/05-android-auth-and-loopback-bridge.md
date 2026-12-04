# 任务 05：本机回环认证 Provider 与移动端安全边界闭环

- **开发顺序**：第 5 步
- **前置依赖**：任务 04
- **复杂度**：**高**（安全关键路径：同机跨 App 攻击面防御、私有 IPC 一次性凭据握手、WebView `CookieManager` 隔离、上游 `ConnectionAuthentication` 注册与 URI 安全基线）
- **推荐模型**：**顶级强推理模型**
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：D7）；参考上游 [`packages/client/connection/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/client/connection/README.md) 与 [`packages/host/authentication-token/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/host/authentication-token/README.md)，以及 `C:\dsh go\dsh go审计-摘要.md`（A-01、A-02、A-04、A-06）

---

## 1. 任务目标

打通「Kotlin 薄壳 ↔ 本机 Node Host ↔ WebView」的端到端受认证连接，使本机 `dsh web` 能安全、无感登录并在手机 WebView 中完整渲染，同时堵住移动端近身攻击面（同机恶意 App 扫回环端口、诱导读私有文件、Cookie 跨端口泄漏）。

## 2. 核心设计要求

### 2.1 Host 侧认证 Provider 插件（`packages/dsh-android-auth/`）
1. 作为标准 Cordis 插件实现，通过 `ctx.inject(['connection', 'connection.authentication'])` 注册自定义 `AuthenticationProvider`（完全对齐上游 Desktop 的 private Desktop Provider 模式，不改上游代码）。
2. **启动握手协议**：
   - Node Host 仅绑定 `127.0.0.1` + OS 随机分配端口（`port: 0`，避免端口冲突与固定端口探测）；
   - 启动时通过**仅限当前应用 UID 可访问的私有 IPC**（例如 app 私有目录下的 `0600` Unix Domain Socket 或继承的匿名文件描述符管道）向 Kotlin 发送 `starting`；
   - Kotlin 生成 256-bit 密码学安全随机凭据，通过该私有 IPC 一次性发给 Host（**不经过命令行 argv、环境变量、URL 或磁盘文件**）；
   - Host 收到合法凭据后创建 owner `PeerScope`（`ctx.connection.createPeer({ principal: owner, interactions: 'answer' })`），注册 Cookie 校验器（`dsh-android-session=<credential>`，恒定时间比对 `crypto.timingSafeEqual`），再发出 `ready({ host: '127.0.0.1', port })`。
   - **严格防重放与异常退出**：重复收到凭据、畸形凭据、或等待凭据期间父进程断开，均必须拒绝激活并退出码非 0（或优雅退出）。
3. **默认路由权限策略**：
   - 本机模式下仅允许通过 `dsh-android-auth` 认证（除非用户显式开启了上游 `remote-connection` 来把手机共享给别的设备）；
   - 所有受保护 HTTP 路由、`/plugins` 动态模块、`/api/*` 与 `/api/remote.mux` WebSocket 必须经过认证，`Host` 与 `Origin` 严格校验由上游 `dsh-client-connection` 保驾护航，不得放宽或绕过。

### 2.2 Kotlin 侧安全 Cookie 注入与清理
1. 收到 Host `ready` 后，在 WebView 发起 `loadUrl("http://127.0.0.1:<port>/")` **之前**：
   - 先清理 `127.0.0.1` 上历史残留的 `dsh-android-session` 与 `dsh-auth-*` cookie（对齐上游 Desktop README 策略，防止不同端口旧 Cookie 堆积随头发送）；
   - 通过 `CookieManager.setCookie("http://127.0.0.1:<port>/", "dsh-android-session=<cred>; Path=/; HttpOnly; SameSite=Strict")` 写入本次随机凭据并 `flush()`；
   - 凭据**绝不出现在 URL query/fragment 中**，且因 `HttpOnly`，WebView 内页面 JS 执行 `document.cookie` 无法读到该凭据。
2. Host 停止或重启时，立刻在内存中擦除旧凭据并清理旧 Cookie。

### 2.3 移动端统一 URI 与路径安全校验库（`android/.../security/SafeUriPolicy.kt`）
从本任务建立全 App 唯一权威的外部输入边界库（供任务 02 文件/链接、任务 08 分享/深链与任务 09 远程代理统一调用，彻底杜绝 dsh go 审计 A-01、A-02、A-06）：
1. **外部 Intent / 分享 / 深链 URI 策略（fail-closed）**：
   - 严禁接受 `file://` URI；
   - 对 `content://` URI：拒绝 `authority` 含 `@` 或 `userInfo != null`；拒绝空 authority；必须通过 `PackageManager.resolveContentProvider` 查到具体 provider，**查不到一律拒绝**；拒绝指向本 App 自身 `packageName` 或自身 provider 前缀的 URI（防止诱导 App 交出自己的 `.env`、凭据或会话文件）；
   - 单文件导入大小硬上限与流式限额读取（防止 OOM 闪退，吸取 dsh go A-07～A-09 教训）。
2. **路径规范化工具**：凡涉及路径前缀判定，必须先完整归一化（解析 `..` 与 `%2e%2e`）后再做前缀归属检查。

## 3. 禁止事项
- 不得把一次性凭据通过 `env`、`argv`、stdout 日志或 `?token=` URL 传递。
- 不得在 WebView 中禁用 `SameSite` 或去掉 `HttpOnly`。
- 不得为了调试方便留下"免认证后门开关"或放行 `0.0.0.0`。

## 4. 产出物清单
- `packages/dsh-android-auth/`（Host 认证 Provider Cordis 插件 + 完整单元测试）
- `android/app/src/main/kotlin/.../security/`（`HostAuthHandshake.kt`、`LoopbackCookieManager.kt`、`SafeUriPolicy.kt` + 完整单测）
- 将任务 02 WebView 与任务 04 前台服务接通，实现**打开 App → 并行加载页 → 自动无感进入本机 `dsh web` 首页**

---

## 5. 验收步骤

### 5.1 自动化单元测试（退出码必须为 0）
```powershell
pnpm --filter @dsh-instant/dsh-android-auth run typecheck
pnpm --filter @dsh-instant/dsh-android-auth run test
cd android
.\gradlew.bat :app:testArm64DebugUnitTest :app:assembleArm64Debug
```
单测必须覆盖：
1. `dsh-android-auth`：合法 Cookie 返回 owner Peer；错误 Cookie/空 Cookie 返回 401；重复送凭据拒绝；父进程断连退出。
2. `SafeUriPolicy`：测试以下攻击向量并断言**全部拒绝**：
   - `file:///data/data/<pkg>/files/dsh-home/.env`
   - `content://0@<pkg>.fileprovider/root/files/.env`
   - `content://evil@<pkg>.provider/secret`
   - `content://non.existent.provider/foo`
   - `content://<pkg>.fileprovider/files/.env`（本 App 自身 provider）
   - `/api/../internal/secret` 与 `/api/%2e%2e/secret` 路径穿越。

### 5.2 真机端到端验收（物理 arm64 真机）
1. **无感登录全链路**：安装 APK，选择「本机引擎」启动，确认：
   - 无需手动复制 token 或填写密码，加载页自动无缝切入本机 `dsh web` 主界面；
   - `/api/remote.mux` WebSocket 建立成功，可新建会话、打开设置页与 Plugins 页。
2. **Cookie `HttpOnly` 隔离验证**：通过 Chrome DevTools (`chrome://inspect`) 调试真机 WebView，在 Console 执行 `document.cookie` 与 `location.href`，确认**两者均不包含 `dsh-android-session` 凭据值**。
3. **重启轮换验证**：在 App 内重启本机引擎，记录重启前后的端口与凭据行为；确认旧端口关闭、新端口分配随机端口，WebView 重新无感进入，旧凭据失效。

### 5.3 安全攻防反向验收（关键必测）
在真机运行本机引擎并记下其监听端口 `PORT` 后，通过 `adb shell` 模拟「同机另一个未授权 App / 进程」发起攻击，**以下全部必须被拒绝**：
1. **无 Cookie 访问首页与 API**：
   ```sh
   adb shell "curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:$PORT/"
   adb shell "curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:$PORT/api/session/list"
   ```
   - 预期：全部返回 **`401`**（绝不能返回 `200`）。
2. **伪造错误 Cookie 访问**：
   ```sh
   adb shell "curl -s -o /dev/null -w '%{http_code}\n' -H 'Cookie: dsh-android-session=wrong' http://127.0.0.1:$PORT/"
   ```
   - 预期：返回 **`401`**。
3. **跨站 Origin 访问（CSWSH / CSRF 模拟）**：携带 `Origin: http://evil.example` 或 `Sec-Fetch-Site: cross-site` 请求回环端口：
   - 预期：返回 **`403`**。
4. **进程命令行与环境变量防泄露检查**：
   - 在真机检查 Node 进程的 `/proc/<pid>/cmdline`、`/proc/<pid>/environ` 及 `adb logcat` 全量日志，搜索本次凭据或 `dsh-android-session=`：结果必须为 **0 命中**。
5. **私有 IPC 文件权限检查**：若使用 Unix Domain Socket，确认其目录与文件权限为 `0700`/`0600`（同机其他 App 无法 `connect()`）。

### 5.4 通过判定标准
- [ ] 5.1～5.3 全部通过，5.3 中 5 项安全攻防测试零失手。
- [ ] 凭据未出现在任何日志、URL、命令行、环境变量或页面 JS 中。
