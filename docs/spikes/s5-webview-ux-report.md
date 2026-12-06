# S5 · WebView 薄壳直连电脑端 `dsh web` 体验报告

任务：`docs/tasks/02-webview-shell-and-remote-direct-spike.md`
日期：2026-12-04 · 测试机：Redmi Turbo 3（peridot，Android 16 / API 36，1220×2712）
壳层：`dev.dshinstant.app` arm64Debug · 电脑端：DSH `dsh web --host 10.33.62.36 --port 3080`

结论：**WebView 薄壳直连方案达标**。七项体验验收与四项反向验收全部按任务书方式实测通过；断链恢复走"壳层刷新可无损恢复"分支，且已有可复跑的自动化脚本。剩余风险集中在两处：硬断链后上游 SPA 不自愈（需要壳层主动探活），以及演示 profile 中第三方插件（鲸鱼挂件）遮挡 composer 右下角按钮。

---

## 1. 环境与隔离

| 项 | 值 |
| --- | --- |
| 电脑端服务 | `dsh web --host 10.33.62.36 --port 3080 --no-open`（另有 `--port 3081` 实例用于多主机测试） |
| 服务隔离 | `DSH_HOME=%LOCALAPPDATA%\dsh-spike\home`（复制自网页端 profile），**不读写本机 `~/.dsh`，不触碰本会话的 127.0.0.1:62457** |
| 手机到电脑 | 手机即热点（wlan2 10.33.62.64），电脑 WLAN 10.33.62.36；手机侧 `curl http://10.33.62.36:3080/` 401 = 可达 |
| 登录 | `?token=` 一次性链接 → 303 + HttpOnly `dsh-auth-*` cookie；壳层不保存 token，只把本次链接交给 WebView |

## 2. 5.1 构建验收

`cd android; .\gradlew.bat :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug`

- 单元测试：49 个 JVM 用例全绿（URL 清洗、注册表编解码、主机控制器、返回状态机、外链策略）。
- Lint：`lintArm64Debug` 完成，无 Error（0 fatal / 0 error）。
- 产物：`android/app/build/outputs/apk/arm64/debug/app-arm64-debug.apk`。

## 3. 5.2 体验验收（真机实测）

| # | 项目 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | 添加并直连电脑端 `dsh web`，token 链接登录，发消息收流式回复，`/api/remote.mux` WS 无卡顿断连 | 通过。添加 `?token=` 链接 → 303 登录 → 首页会话 → 发 "hi" 后数秒内流式完成（"Hey! What can I do for you today?"），会话视图/侧栏正常 | `s5/s5-02-add-dialog.jpg`、`s5/s5-09-add-token-link.jpg`、`s5/s5-10-token-login.jpg`、`s5/s5-13-streaming-reply.jpg` |
| 2 | 竖屏/横屏安全区不遮挡，无整页横向滚动 | 通过。横屏 2712×1220 重排为侧栏图标 + 会话布局，宿主栏全宽，状态栏/导航条/挖孔不压内容，无横向滚动 | `s5/s5-14-landscape.jpg` |
| 3 | 软键盘弹出不遮输入框，收起无残留空白 | 通过。键盘弹起 composer 上移贴边；收起后页面回落无空白，edge-to-edge padding 正确 | `s5/s5-11-keyboard.jpg`、`s5/s5-22-attachment-keyboard-hidden.jpg` |
| 4 | 返回手势：抽屉打开时关抽屉不退出；设置弹窗关闭；主页面两次返回退出 | 通过。①抽屉打开 → 返回只关抽屉（点上游同一 toggle 按钮，webView 内为 md 布局左栏）；②"更多"菜单浮层打开 → 返回只关浮层（原生 Escape 派发，未注入 JS）；③根页面首次返回 toast"再按一次退出"，第二次回到桌面 | `s5/s5-15-drawer-open.jpg`、`s5/s5-16-back-closes-drawer.jpg`、`s5/s5-17-more-panel.jpg`、`s5/s5-18-back-closes-popup.jpg`、`s5/s5-36-back-confirm-toast.jpg` |
| 5 | 附件上传选图并发送成功 | 通过。composer "+" → 文件 → 系统选择器选图 → 缩略图进入 composer → 发送，模型正确读出图片内容 | `s5/s5-19-attach-menu.jpg`、`s5/s5-20-file-command.jpg`、`s5/s5-21-attachment-attached.jpg`、`s5/s5-23-attachment-composer-open.jpg`、`s5/s5-24-attachment-sent.jpg` |
| 6 | 两个主机来回切换 3 次不串台 | 通过。第二个 origin 为同一 profile 的 `:3081` 实例（端口不同即不同 origin，cookie 作用域隔离）。来回切 6 次，3080 始终渲染其旧会话（Greeting/对话），3081 始终渲染它自己的首页（探索未至之境），无串台、无 401 | `s5/s5-37-second-host.jpg`、`s5/s5-38-host-list-two.jpg`、`s5/s5-39-switch-1..6.jpg` |
| 7 | 启停插件后手机刷新/HMR 同步 | 通过。手机插件页开关"自定义插件索引"后，插件页**无需刷新**立即出现"已安装 / 发现"两个标签页（HMR 生效）；换到 3081 客户端重新打开插件页同样显示两个标签页（服务端持久化，非本地 state）；关闭后详情页显示"共 2 个 · 2 已停用"，刷新后"发现"标签页消失 | `s5/s5-50-plugins-page.jpg`、`s5/s5-51-plugin-toggled.jpg`、`s5/s5-52-plugin-cross-client.jpg`、`s5/s5-53-plugin-toggle-off.jpg`、`s5/s5-56-plugin-tabs-after-disable.jpg` |

> 说明：第 7 项是在手机端完成开关动作的（写入同一 profile patch、走同一条服务端广播路径，电脑端点同一开关效果相同）。本机真实电脑端 Plugins 页未改动，避免影响本会话所用 profile。

## 4. 5.3 反向验收

### 4.1 凭据不落盘、不进日志

- `run-as dev.dshinstant.app ls -R files shared_prefs databases`：只有 `files/hosts/hosts.json`、`shared_prefs/shell.xml` 与 WebView 自带偏好；**无 databases**。
- `hosts.json` 仅含 `schemaVersion/hosts(id,name,kind,transportType,origin,lastUsedAt)`，token 未出现；render 时已剥离 Android `JSONObject` 对 `/` 的 `\/` 转义。
- `run-as ... grep -rIl -e token -e cookie -e dsh-auth`：0 命中。
- `adb logcat -d` 全量搜索 `token|cookie|dsh-auth|Set-Cookie`：只命中 adb 回显的本条命令与 `AudioTrack` 的 `token: (null)`，App 自身 1700+ 行日志 0 命中。

### 4.2 危险 scheme 拒绝（添加主机 + 网页内导航）

添加主机输入框：

| 输入 | 结果 | 证据 |
| --- | --- | --- |
| `file:///etc/hosts` | 保持对话框，行内红字"只支持 http:// 或 https:// 地址"，不崩溃、不导航 | `s5-31-reject-file`（早期英文工具提示版 `s5/s5-25-reject-file.jpg`/`s5/s5-26-reject-file-error.jpg`） |
| `javascript:alert(1)` | 同上，行内红字拒绝 | `s5/s5-31-reject-javascript.jpg` |
| `content://com.android.providers.media.documents/document/1` | 同上 | `s5/s5-32-reject-content.jpg` |
| `http://127.0.0.1:3080` | 拒绝并提示"127.0.0.1 / localhost 是本机引擎的保留地址，请填电脑的局域网地址" | `s5/s5-33-reject-loopback.jpg` |

网页内导航（DevTools `location.href=...` 注入，四种分别测）：`file:///etc/hosts`、`content://...`、`javascript:alert(document.domain)`、`http://127.0.0.1:3080/` 全部被 `shouldOverrideUrlLoading` 拦截，页面 URL 保持 `http://10.33.62.36:3080/`，并 toast"已阻止不安全的链接"（`s5/s5-34-inpage-file-blocked.jpg`、`s5/s5-35-inpage-schemes-blocked.jpg`）。

策略要点：同 origin 留在 WebView；其他 `http(s)` 交系统浏览器；非 `http(s)`（`javascript/file/content/data/blob/intent/about/chrome/...`）一律拒绝；`127.0.0.1/localhost/::1` 视为设备本机保留地址拒绝：手机上的 `127.0.0.1` 是手机自己。

### 4.3 渲染进程崩溃不闪退

- 注入方式：`adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>` → DevTools `Page.crash`。
- 结果：App pid 不变（未闪退）；约 1 s 后 webView 区域显示 HARNESS "Loading plugins…" 与 toast"页面渲染进程已重启"；约 9 s 后完整恢复原会话，无白屏残留。
- 实现：`setRendererPriorityPolicy(RENDERER_PRIORITY_BOUND, true)` + `onRenderProcessGone` 中 remove/destroy 旧 WebView、200 ms 后重建并重新加载当前 origin。
- 证据：`s5/s5-45-renderer-crash-1s.jpg`、`s5/s5-46-renderer-crash-4s.jpg`、`s5/s5-47-renderer-recovered.jpg`。

### 4.4 断链后恢复（含自动化重连脚本）

**风险前置说明（用户已要求）**：本机网络依赖测试机热点。手机热点是本机唯一上行，`svc wifi disable` 会同时关闭热点 → PC 断网 → 本会话的模型调用会中断。因此自动化脚本默认不使用"真断热点"，改用**等价的服务端硬断链**（kill `dsh web` 进程 → 5 s 后重启），TCP 连接被硬性断开、上游 WS 观察到 disconnect 并重连，但电脑端互联网与本会话不受影响。真实热点断开版保留为 `-Mode DeviceHotspotDrop`，必须显式加 `-IUnderstandUplinkDrops`，脚本在缺省时会拒绝执行并把风险打印出来。

脚本：`scripts/verify-reconnect.ps1`（PowerShell 7，仓库内可复跑）

```powershell
pwsh -File scripts/verify-reconnect.ps1                    # 默认服务端硬断链，10 步全自动
pwsh -File scripts/verify-reconnect.ps1 -Mode DeviceHotspotDrop -IUnderstandUplinkDrops
```

步骤：设备/App 健康检查 → 基线截图 → 确认 3080 监听 → kill 服务 → 等待端口关闭 → 5 s 断链 → 断链截图 → 重启服务 → 等端口就绪 → 等页面自愈 45 s → 若未自愈点宿主栏"刷新" → 再等自愈 → 截图 → 断言（无登录提示、同会话仍在、无错误页）。日志与截图分别写入 `%LOCALAPPDATA%\dsh-spike` 与 `docs/spikes/reconnect/`。

实测（两次，日志 `reconnect-20261204-131302.log` / `131401.log` / `131832.log`）：10/10 PASS。

| 时间点 | 状态 |
| --- | --- |
| 断链 5 s | 页面保留最后画面，宿主栏转为离线（onLost 回调） |
| 服务重启后 45 s | **页面未自愈**：停在白屏，只剩鲸鱼插件挂件；宿主栏回到绿色在线 |
| 点"刷新"后 6 s | 完整恢复：Greeting / 对话 / 轨迹，旧会话仍在，无 401、无错误页 |

证据：`docs/spikes/s5/reconnect/00-baseline.jpg`、`01-link-down.jpg`、`03-recovered.jpg`、`04-manual-refresh.jpg`。

**结论**：满足任务书"确认上游 WS 自动恢复，或壳层刷新可无损恢复"的后者；刷新后会话与登录态无损。

## 5. 实现要点

- 纯 framework，无 AndroidX：`setDecorFitsSystemWindows(false)` + `WindowInsets.Type.systemBars()/ime()/displayCutout()` 取 max 转 root padding，API 29 回退 `adjustResize`。未向远程页注入任何布局补丁。
- 返回路由器只看上游自有标记（只读探测，不注入）：`[data-shortcut-modal="sidebar"]` 宽度 >120 判抽屉，`[role=dialog][aria-modal=true]`、`[data-menu-popup]` 可见判浮层。抽屉用点击上游 `[data-sidebar-toggle]` 关闭，浮层用原生 Escape 派发（`dispatchKeyEvent`），与键盘用户一致。
- 主机持久化：`filesDir/hosts/hosts.json` 原子写（tmp + rename，失败回退），`currentId` 存 SharedPreferences；只存 canonical origin；写入前经过与 `hosts.schema.json` 一致的严格编解码（拒绝未知字段、凭证键、重复 id、非 canonical origin、>64 条）。
- 直连 LAN `http` 仅在 **debug 变体**放开 cleartext（`src/debug/res/xml/network_security_config.xml`），release 保持 HTTPS-only。
- 状态栏：主机名 + 在线/离线点 + 刷新 / 主机两个动作，高 40 dp，不覆盖 `ui-sidebar` 左上角按钮与 composer。

## 6. 已知问题与任务10输入清单

| 优先级 | 问题 | 建议（任务10 输入） |
| --- | --- | --- |
| P1 | 硬断链 45 s 内 SPA 不自愈，停在白屏（只剩插件挂件），壳层状态栏仍显示绿色 | 上游：`/api/remote.mux` 断开后自动指数退避重连，并在恢复后重新拉取会话快照；壳层：任务10 加周期性同源探活（`fetch('/')` 连续失败 → 自动 reload，并在 UI 上先转黄再红） |
| P1 | 401/登录过期时只显示空白首页与"开始使用"登录卡，壳层无从判断 | 上游给壳层一个明确信号（登录页 URL 或 `dsh-unauthorized` 响应头）；壳层据此提示"需重新登录"并给一键回主机列表 |
| P2 | 演示 profile 的鲸鱼挂件在竖屏遮住 composer 右下角按钮（键盘收起时最明显） | 属用户插件，非壳层缺陷；报告中记录，任务10 评估是否在窄屏隐藏挂件 |
| P2 | 添加主机只有 token 链接，没有"重新登录"入口 | 壳层加"重新登录"= 清该 origin cookie 后回主机列表 |
| P3 | release 不能用明文 LAN http | 任务09/11 决定：自签证书 + 壳层信任，或 reverse proxy 加 TLS |

### 6.1 任务 10 处理状态（2026-12-06 更新）

任务 10 交付了 `@dsh-instant/dsh-android-ui`（增量 Client 插件）与壳层桥接，
只覆盖上表中属于"页面内 UI 适配"的部分；安全区、返回栈联动与 44 px 触控区
已在插件内落地并有单测覆盖（详见 `docs/tasks/10-implementation-notes.md`）。
真机复测尚未执行，因此下表的"已解决"均指**代码完成、自动化验证通过**。

| 优先级 | 状态 | 说明 |
| --- | --- | --- |
| P1 硬断链白屏 | **未解决（壳层/上游）** | 插件运行在断链后的同一页面内，看不到 `/api/remote.mux` 状态，无法自愈；需按建议在壳层加同源周期性探活 + 黄→红指示 + 自动 reload，并由上游补退避重连与快照重拉 |
| P1 401 空白首页 | **未解决（上游/壳层）** | 需上游给壳层明确信号（登录页 URL 或 `dsh-unauthorized`），壳层再提示"需重新登录"并给一键回主机列表 |
| P2 鲸鱼挂件遮挡 composer | **未处理（用户插件）** | 插件已提供 `data-dsh-adapt="off"` 退出机制与安全区/键盘 CSS 变量供该类挂件接入，但不隐藏其它插件的 UI；建议在演示 profile 侧调整或让挂件自行上移 |
| P2 添加主机缺"重新登录"入口 | **未处理（壳层）** | 属壳层主机列表交互，需清该 origin cookie 后回列表 |
| P3 明文 LAN http | **未处理（任务 09/11）** | 维持 debug-only cleartext、release HTTPS-only 的现状 |
| 返回手势 | 任务 10 新增插件级接管 | 五级优先级（模态 → 右侧面板 → 左侧抽屉 → 全局面板 → 交还壳层）由 `window.__DSH_ANDROID_BACK__` 返回 `consumed/pass/absent`；原版远程主机无插件时壳层仍走原 `OverlayProbe` + Escape 回退 |
| 安全区/软键盘 | 任务 10 新增兜底 | 壳层推送 `__DSH_ANDROID_VIEWPORT__`，插件映射为 `--dsh-android-inset-*`、`--dsh-android-ime-height`、`--dsh-android-viewport-height` 并切换 `data-dsh-android-ime`；壳层仍负责 root padding |
| 触控/横向溢出 | 任务 10 新增 | 菜单/选项 44 px 最小高度、表格与代码块内部横向滚动（`overscroll-behavior-x: contain` 避免误触系统返回）、`data-dsh-adapt="off"` 退出机制 |

## 7. 截图索引

全部截图位于 `docs/spikes/s5/`（610px 宽压缩版；原始 1220×2712 截图保留在本机 `docs/spikes/`，未入库）：体验 01–24、反向 31–36、多主机 37–39、渲染崩溃 45–47、插件 50–56、断链 `docs/spikes/reconnect/00-04`。


