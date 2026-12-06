# Task 08 真机端到端证据（Capability Seam）

记录时间：2026-12-05。设备：Xiaomi `24069RA21C`，Android 16 / SDK 36，arm64-v8a（序列号 `40e91b6f`）。

## 1. 自动化测试与构建（已完成，退出码 0）

| 命令 | 结果 |
| --- | --- |
| `pnpm run typecheck` / `pnpm run test` | android-protocol 108、dsh-android-notifications 7、dsh-android-bridge 23 全绿 |
| `gradlew --no-daemon :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug` | BUILD SUCCESSFUL（含 capability 15 个测试：协议/QR/通知） |
| Kotlin capability 单测 | `CapabilityProtocolTest` / `QrDecoderTest` 全通过 |

端到端链路：chat（WebView）→ canary 插件路由 → JS bridge（`@dsh-instant/dsh-android-bridge`）→ 抽象 socket `files/capability-ipc/capability.sock` → Kotlin `CapabilityServer` `/capability.host` → `CapabilityRuntime` 派发。socket 已确认真实存在（`srw-------`，路径与 `CapabilityContract` 一致）。

## 2. 真机实测

### 2.1 第三方插件热调用原生能力（5.2-5）
- canary 增加 `ctx.inject(['android'], …)` 后经 Plugin Manager 安装并 `立即启用`，HMR 生效（宿主进程不重启）。
- `GET /canary/android/info` → `{"ok":true,"info":{...}}`，实际返回：
  `{"platform":"android","sdkInt":36,"release":"16","manufacturer":"Xiaomi","model":"24069RA21C","supportedAbis":["arm64-v8a"],"appVersionName":"0.1.0-alpha.0","appVersionCode":1,"screenWidthPx":1220,"screenHeightPx":2712,"densityDpi":480,"orientation":"portrait","locale":"zh-TW","nightMode":true,"appState":"foreground"}`
  —— 任意第三方插件无需改 APK 即可读取设备能力。

### 2.2 通知（后台通知闭环的核心链路）
- 首次调用失败：`{"ok":false,"code":"UNAVAILABLE","message":"capability request failed"}`。
  根因（服务端补日志后）：`RemoteException` 来自 `PreferencesHelper.createNotificationChannel` —— 通知渠道引用了不存在的 **channel group** `dsh_agent`。
- 修复：`CapabilityNotifications.ensureChannel()` 先 `createNotificationChannelGroup(NotificationChannelGroup("dsh_agent", …))` 再建 channel。
- 重装后验证（主进程 pid 23639）：
  - 前台调用 → `{"ok":true,"receipt":{"posted":false,"suppressedBy":"foreground"}}`（前台不打扰）。
  - App 切后台后调用 → `{"ok":true,"receipt":{"posted":true,"notificationId":99769}}`；`dumpsys notification` 可见 `NotificationRecord … id=99769 … channel=dsh_agent_events … flags=AUTO_CANCEL … groupKey=dsh_agent … vis=PRIVATE`，且 `NotificationChannelGroup mId='dsh_agent'` 已创建。
- 待补：`agent/turn-stopping` / 审批等待时由通知插件自动投递（需一轮长对话 + 后台回合）、通知点击回跳到对应会话。

### 2.3 恶意 Intent 注入（5.3-1）
`adb shell am start -W -a android.intent.action.SEND -t text/plain --eu android.intent.extra.STREAM <uri> -n dev.dshinstant.app/.capability.ShareReceiverActivity`：
- `file:///data/user/0/dev.dshinstant.app/files/dsh-home/.env` → 活动正常结束，`files/incoming-shares` 0 条目，无 `DshShare` 错误日志（静默拒绝）。
- `content://com.evil.provider/secret`（不可解析 provider）→ 同样静默拒绝，无拷贝。
- `content://media/external/file/1000011660`（伪造 grant，shell 不能授权 MediaProvider 读）→ 未落盘、无崩溃：读取失败被捕获，未泄漏。
- 文本分享（`EXTRA_TEXT`）→ 接收器正常结束（文本分享发布 payload，不落盘）。

### 2.4 设备事实与日志卫生
- 主进程/宿主 pid 变化记录：宿主 21676 →（重装后）24714 →（再重装）23639 →（当前）37625；每次重装运行时解包 13–30 s。
- `adb logcat -s DshCapability:*` 仅记录方法名与错误类型，未打印参数载荷。

## 3. 2026-12-06 补充实测（全部在 canary `0.1.1-alpha.0` 上完成）

### 3.1 前台 UI 桥按需拉起（修复真实缺陷）
- 症状：启动时由 `MainActivity` 直接启动透明 `CapabilityHostActivity` 保活；用户按返回键关闭后，`files.pickDocument()` 立即失败
  `{"ok":false,"code":"UNAVAILABLE","message":"foreground UI is not attached"}`。
- 修复：`CapabilityRuntime.awaitUiBridge(context, waitMs=1500)`（首次请求时 `FLAG_ACTIVITY_NEW_TASK` 拉起 `CapabilityHostActivity` 并 25 ms 轮询）；
  `CapabilityHost.requireUiBridge()` 改为调用它；`CapabilityHostActivity` 在请求完成/取消/超时后延时 `finish()` 自动退出；
  `MainActivity` 不再启动时拉起 trampoline（避免吞掉返回键）；manifest 增加 `launchMode="singleTop"`。

### 3.2 SAF 取文件（5.2-4，已通过）
- 点击 canary `Pick file` → 小米 `com.android.fileexplorer/.picker.PickMainNavigatorActivity` 底部弹层（安全存取/最近/瀏覽）。
- 从 `最近` 选中 `share-test.md` → `確認`，30 s 内返回：
  `Pick file: {"ok":true,"file":{"name":"share-test.md","mimeType":"text/plain","size":5092,"path":"/data/user/0/dev.dshinstant.app/files/capability-ipc/capability-picked/share-test.md"}}`
- 内容一致性：暂存文件 `md5 9654e3a75daaea93ff8efa53a4930e5b` = 源文件 `/sdcard/Download/share-test.md` 的 md5。
- 说明：小米选择器忽略 `text/plain` 过滤（仍列出图片/文本），且超 30 s 返回 `{"ok":false,"code":"TIMEOUT","message":"files.pickDocument timed out after 30000 ms"}`；
  每次超时会主动 `finishActivity` 关掉遗留的选择器。

### 3.3 扫码（5.2-3 / 5.3-2，权限与取消路径通过）
- 首次点击 `Scan QR` → 系统相机权限对话框；点 `拒絕` → `{"ok":false,"code":"PERMISSION_DENIED","message":"user did not complete the request"}`，无闪退、无循环弹窗（截图 `screenshots/08-qr-scanner.png`）。
- 重新发起并点 `本次使用允許` → `QrScannerActivity` 打开（黑色受保护预览 + 底部提示 `Scan a QR code for the canary`，截图 `screenshots/08-qr-scanner-granted.png`）；按返回键 → `{"ok":false,"code":"USER_CANCELLED",…}`。
- 物理二维码解码受限于只有一块屏幕，未做“隔屏扫描”；解码逻辑由 `QrDecoderTest` 单测覆盖（含 `https://example.com/?login=qr#secret123456`）。

### 3.4 系统相册分享给 dsh-instant（5.2-2，已通过）
- 小米相册打开截图 → 左下 `傳送` → 分享面板选 `DSH Instant`。
- `DshShare` 日志：`share intent: 1 uri(s)` → `share uri accepted: provider=com.miui.gallery` → `share uri staged: Screenshot_2026-12-05-18-45-13-515_dev.dshinstant.app.jpg 189763 bytes`。
- canary 订阅 `share.onIncoming` 并暴露 `/canary/android/events`，实测返回：
  `{"ok":true,"shareCount":1,"shares":[{"files":[{"name":"Screenshot_…jpg","mimeType":"image/jpeg","size":189763,"path":"/data/user/0/dev.dshinstant.app/files/capability-ipc/incoming-shares/d037125f-…/Screenshot_….jpg"}],"providerPackages":["com.miui.gallery"]}]}`
  —— 真实系统 provider grant → 私有暂存 → capability bridge `share.received` → 第三方插件回调，全链路打通。
- 落盘位置修正：分享统一落在 `files/capability-ipc/incoming-shares/<uuid>/`（非 `filesDir/incoming-shares`），由 `CapabilityContract.sharesDir()` 决定。

### 3.5 通知点击回调（5.2-1 的宿主侧闭环）
- 前台 `notify` → `{"posted":false,"suppressedBy":"foreground"}`；切后台再调用 → `{"posted":true,"notificationId":99769}`。
- `cmd statusbar expand-notifications` 点通知 → canary `/canary/android/events` 返回 `clickCount:1`，payload `{"notificationId":99769,"clickedAt":"2026-12-06T05:17:58.998138Z"}` —— `notification.clicked` 事件经桥接进入插件。
- 说明：canary 只记录事件，不做会话跳转；宿主侧通知点击回跳 UI 仍按 `08-implementation-notes` 的实现路径保留。

### 3.6 恶意分享向量（5.3-1，全部拒绝）
最近一次实测（`adb logcat -s DshShare`）：
- `content://0@com.evil.fileprovider/x` → `share uri rejected: content URI authority contains forbidden characters`，未落盘。
- 早前：`file:///…/dsh-home/.env` 与 `content://com.evil.provider/secret` 均被静默拒绝（`incoming-shares` 0 条目）；伪造 grant 的 `content://media/external/file/…` 读取失败被捕获，未泄漏。
- 未信任的 provider 包不会进入 `providerPackages`，`files` 数组为空时也不会发布事件。

### 3.7 日志卫生（5.3-3）
- `adb logcat -d -t 80000` 中按 `sk-[A-Za-z0-9]{12,}` / `Bearer <token>` / `"credential"` / `api_key=…` 扫描：**0 命中**。
- `DshCapability` 只记录方法名与错误类型（`capability method failed: <method>`），不打印参数载荷；分享只记录 uri 数量与拒绝原因（不含文件内容）。

## 4. 仍未覆盖
- [ ] 真实物理二维码隔屏扫描（环境限制；解码逻辑已单测）。
- [ ] 通知点击回跳具体会话 UI（事件已打通，跳转交互未在真机点击路径上验收）。
- [ ] `agent/turn-stopping`、审批等待时由通知插件自动投递（需要一轮长对话/后台回合，本轮未构造）。
- [x] 5.3-1 补充 `content://0@<pkg>.fileprovider/...` 攻击向量实测。
- [x] 5.3-2 相机权限拒绝 → `PERMISSION_DENIED`。
- [x] 5.3-3 日志密钥扫描 0 命中。
- [x] 5.2-1 通知投递 + 点击事件回调。
- [x] 5.2-2 相册分享 → 私有暂存 → `share.received`。
- [x] 5.2-4 SAF `pickDocument()` 读取成功。

