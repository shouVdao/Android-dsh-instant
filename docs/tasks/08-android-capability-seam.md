# 任务 08：Android 原生能力接缝 `ctx.android`（可被任意插件复用与替换）

- **开发顺序**：第 8 步（可与任务 06、07 并行推进）
- **前置依赖**：任务 05（依赖私有 IPC 与 `SafeUriPolicy` 安全基线）
- **复杂度**：**中高**（跨 Kotlin + Node/TS 双端异步 IPC、权限请求、SAF 文件边界、系统分享/深链安全防线与 Cordis Service Definition 设计）
- **推荐模型**：中等主力模型 / 强推理模型
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：不变量 4、D7）；参考上游 capability seam 规范（Service Definition / Service Provider / Consumer 三角色分离）

---

## 1. 任务目标

把手机原生能力建设成标准的 **Cordis Capability Seam（`ctx.android`）**，而不是写死在某个功能里。从此：
- 任务 09（远程主机扫码）可直接复用 `ctx.android.camera.scanQr()`；
- 任意第三方插件只需 `ctx.inject(['android'])` 即可发送系统通知、响应系统分享、调起 SAF 文件选择、读取剪贴板或触发震动；
- 在非手机环境运行同一插件时，因缺少 `android` 服务按 Cordis 规则自然不激活或优雅降级。

## 2. 核心设计要求

### 2.1 三角色拆包设计（对齐上游 capability seam 约定）
1. **Service Definition（`packages/dsh-android/`）**：
   - 纯接口与事件声明，零 Kotlin/平台耦合，导出 `Context` 声明合并（`ctx.android`）与标准错误码 `AndroidCapabilityError`（`PERMISSION_DENIED`、`USER_CANCELLED`、`UNAVAILABLE`、`TIMEOUT`、`INVALID_URI`、`PAYLOAD_TOO_LARGE`）。
   - 核心能力面（v1 最小闭环，全部支持 `AbortSignal` 取消）：
     - `notifications.post(req)` / `notifications.cancel(id)` + 点击回跳事件 `android/notification-clicked`；
     - `share.onIncoming(handler)`（监听其他 App 通过系统 `ACTION_SEND` / `ACTION_SEND_MULTIPLE` 分享进来的文本或安全副本文件）；
     - `files.pickDocument(opts)` / `files.pickDirectory()`（基于 Android SAF，返回受控临时副本或授权流，不裸露危险原始路径）；
     - `camera.scanQr(opts)`（返回扫码结果字符串，供任务 09 QR 登录与任意插件复用）；
     - `clipboard.readText()` / `clipboard.writeText(text)`（读剪贴板前需按需确认或受权限边界管控）；
     - `haptics.impact(style)` 与 `device.info()`（脱敏设备信息：Android 版本、ABI、屏幕方向/折叠态，不含 IMEI/序列号/MAC）。
2. **Service Provider（`packages/dsh-android-bridge/`）**：
   - 通过任务 01/05 的私有 IPC 通道与 Kotlin 侧通信，实现 `ctx.android`；
   - 并发请求管理：独立 `requestId`、超时清理、取消帧下发、插件卸载（`ctx.effect`）自动撤销事件订阅。
3. **默认内置 Consumer（`packages/dsh-android-notifications/` 等轻量示例插件）**：
   - 监听上游 `agent/turn-stopping` 或会话完成/等待审批事件，当 App 在后台时自动调用 `ctx.android.notifications.post(...)` 发送「回合完成 / 需要审批」系统通知，点击通知直接切回对应会话。

### 2.2 Kotlin 侧原生执行器与安全红线
1. **权限优雅处理**：动态权限（通知、相机）按需申请；用户拒绝或勾选「不再询问」时返回明确 `PERMISSION_DENIED` 并提供可恢复指引，绝不崩溃或永久卡死。
2. **系统分享与深链强制过 `SafeUriPolicy`（任务 05）**：
   - 收到外部 `ACTION_SEND` / `ACTION_VIEW` Intent 时，**先校验后读取**：拒绝 `file://`、拒绝含 `@`/`userInfo` 的 `content://`、拒绝未知 provider、拒绝指向本 App 自身 provider 的 URI；
   - 校验通过的文件流式拷贝到隔离的 `incoming-shares/` 临时目录（硬上限如 32 MB，超限直接拒绝），并带自动过期清理。
3. **调用权边界**：`ctx.android` 属于 Host 侧服务；模型不能在未经工具注册和审批的情况下直接调用 `ctx.android`；若未来有插件把它包装成模型工具，需自行遵守 `ctx.tools` 审批机制。

## 3. 禁止事项
- 不得把第三方插件的能力调用协议做成 dsh go 那种 JSON 视图 DSL——`ctx.android` 只提供原生系统能力，UI 仍由插件自己的 `dsh.client` 在 WebView 中渲染。
- 不得绕过 `SafeUriPolicy` 直接对外部 Intent 调用 `contentResolver.openInputStream()`。
- 不得把敏感内容（如用户剪贴板全文、扫码得到的登录 QR URL）打入 logcat 或 Node 日志。

## 4. 产出物清单
- `packages/dsh-android/`（Service Definition + TS 类型 + 文档）
- `packages/dsh-android-bridge/`（IPC Provider 实现 + 单测）
- `packages/dsh-android-notifications/`（默认 Consumer：后台回合完成/审批提醒插件 + 单测）
- `android/app/src/main/kotlin/.../bridge/`（Kotlin 原生能力分发器、通知、SAF、CameraX/ZXing 扫码页、分享接收器 + 单测）
- 更新 `packages/bundle-android-app/cordis.patch.yml` 挂载上述包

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
1. IPC 请求成功、失败、超时、调用方 `AbortSignal` 取消、插件 unload 后订阅自动释放；
2. 分享接收器复用 `SafeUriPolicy` 拒绝所有恶意 URI 与超大文件（> 32 MB）；
3. 后台通知插件在 App 处于前台时不打扰、在后台触发 `agent/turn-stopping` 或审批等待时正确投递通知。

### 5.2 真机端到端验收（物理 arm64 真机）
1. **后台通知闭环**：在手机本机模式发起一轮较长对话，立刻把 App 切到后台；等待回合结束（或触发工具审批），确认系统状态栏弹出通知；点击通知准确切回 App 并定位到对应会话。
2. **外部系统分享**：在手机系统相册/浏览器选中一张图片和一段文字，通过 Android 系统分享菜单分享给 `Android-dsh-instant`，确认 App 接收并安全落入 `incoming-shares/`，触发 `share.onIncoming` 回调。
3. **扫码能力**：通过测试插件或调试触发 `ctx.android.camera.scanQr()`，授予相机权限并扫描一个测试二维码，准确返回二维码字符串；再测按返回键取消扫码，确认返回 `USER_CANCELLED` 且释放相机硬件。
4. **SAF 文件选择**：调用 `files.pickDocument()` 选中手机 `Downloads/` 中一个文本文件，Host 成功读取内容。
5. **第三方插件可复用性验证**：更新任务 06 的 `plugin-e2e-canary`，增加 `ctx.inject(['android'])` 调用 `haptics.impact()` 与 `notifications.post()`，通过 Plugin Manager 热重载后在真机实测通过——证实**任意第三方插件无需改 APK 即可调用手机原生能力**。

### 5.3 安全与权限反向验收
1. **恶意 Intent 注入测试（A-01/A-02 回归）**：使用 `adb shell am start` 构造以下恶意分享/打开 Intent 发给本 App：
   ```sh
   adb shell am start -a android.intent.action.SEND -t text/plain --eu android.intent.extra.STREAM "file:///data/data/<pkg>/files/dsh-home/.env" <pkg>
   adb shell am start -a android.intent.action.SEND -t text/plain --eu android.intent.extra.STREAM "content://0@<pkg>.fileprovider/files/.env" <pkg>
   ```
   - 预期：App 全部静默安全拒绝或展示「不支持的文件来源」提示，**绝不崩溃、绝不拷贝 `.env` 到 `incoming-shares/`、绝不回传给 Host**。
2. **拒绝权限不崩溃**：在系统设置拒绝相机权限后调 `camera.scanQr()`，确认返回 `PERMISSION_DENIED` 错误码，不闪退、不死循环弹窗。
3. **防日志泄密检查**：扫描一次包含 `https://example.com/?login=qr#secret123456` 的二维码后检查 `adb logcat` 与 Host 日志，确认 `secret123456` **0 命中**。

### 5.4 通过判定标准
- [ ] 5.1～5.3 全部通过，恶意 Intent 攻击测试零失手。
- [ ] 第三方插件 `plugin-e2e-canary` 实测成功复用 `ctx.android`。
