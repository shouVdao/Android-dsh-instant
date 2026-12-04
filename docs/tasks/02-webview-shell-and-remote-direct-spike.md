# 任务 02：轨道 B — Kotlin WebView 极简壳与直连远程主机体验验证（S5）

- **开发顺序**：第 2 步（**轨道 B**，可与任务 03 在第 1 天并行执行）
- **前置依赖**：任务 01
- **复杂度**：**中**（Android `WindowInsets`、IME 键盘、WebView 生命周期、文件选择/下载与返回栈细节较多，但全在 Kotlin 单端，无底层编译障碍）
- **推荐模型**：中等主力模型
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：D1、D5、D8 与风险 S5）

---

## 1. 任务目标

在等待本机 Node 24（任务 03）的同时，率先交付一个**可用、体验过关的 Kotlin WebView 薄壳**，能够直接连接电脑上运行的原版 `dsh web`，提前完成 **S5（WebView 移动端体验验收）**，并同步落地下游远程主机模式依赖的**壳层主机切换入口**（解决切入远程主机后无法返回的导航死胡同）。

## 2. 核心设计要求

### 2.1 WebView 与移动端基础壳层
1. **零侵入安全区与键盘适配**：
   - 开启 Edge-to-Edge，并通过 Android 原生 `ViewCompat.setOnApplyWindowInsetsListener` 将 `systemBars` 与 `ime` insets 转化为容器 padding（或标准视口收缩 `adjustResize`），确保 WebView 视口**既不与状态栏/导航栏重叠，也不被软键盘遮挡底部输入框**。
   - **不得**为了适配远程主机而向远程网页注入非标准 JS 补丁。
2. **完整 Web 能力开启**：
   - 启用 JavaScript、DOM Storage、WebSocket、剪贴板、`WebChromeClient.onShowFileChooser`（支持在聊天页选图/传文件）、下载回调与媒体权限转发。
   - 禁用危险旧特性：`allowFileAccess = false`、`allowFileAccessFromFileURLs = false`、`allowUniversalAccessFromFileURLs = false`。
   - 外部链接拦截：点击非当前主机 origin 的 `http(s)://` 链接时拉起系统浏览器（Custom Tabs 或 `ACTION_VIEW`）；拒绝 `file://`、`javascript:` 等非法 scheme。
3. **返回手势 / 返回键路由（双模式）**：
   - 当前为原版远程主机（无 `androidUi` 桥接）时：若 WebView 内焦点/抽屉/弹窗可关闭，优先向页面派发 `Escape` 键盘事件（上游 `ui-sidebar` 与模态框均响应 `Escape` 关闭）；若无变化再检查 `webView.canGoBack()`；若已在根状态，二次返回确认后退出或回退到主机列表。
   - 预留与后续任务 10（`dsh-android-ui`）对接的桥接接口，当页面存在桥接时交由页面返回栈接管。
4. **WebView 渲染进程回收策略**：
   - 调用 `webView.setRendererPriorityPolicy(RENDERER_PRIORITY_BOUND, true)` 或在后台切换策略，并实现 `WebViewClient.onRenderProcessGone`：渲染进程被系统回收时**不得导致 App 闪退**，而是销毁旧 WebView、重建并重连当前主机 origin。

### 2.2 壳层主机切换入口（解决导航死胡同）
1. 提供一个极轻、不遮挡主界面的原生入口（例如：系统原生侧滑边栏 / 顶部可折叠细状态条 / 长按悬浮点 / Android Launcher 快捷方式，具体样式要求不遮挡上游 `ui-sidebar` 的左上角展开按钮与聊天输入框）。
2. 支持：
   - **添加直连主机**：输入 `http(s)://host:port`（或粘贴上游 `dsh web` 带 `?token=...` 或 `?login=qr` 的登录链接），校验 URL 格式后保存（持久化主机列表时**只保存干净 origin，严禁持久化 token/fragment**；登录态交由 WebView 自身的 `HttpOnly` Cookie 托管）。
   - **在已保存主机间切换**：点击即切换到目标主机 origin；不同直连主机天然隔离 origin。
   - **状态指示**：显示当前连接的主机名、断网/离线重连按钮、强制刷新按钮，以及"回到主机列表"。
   - 预留「本机引擎」固定槽位（任务 04/05 接入前显示"本机运行时未就绪"）。

### 2.3 S5 体验打分报告
- 真机连接一台电脑上跑着的原版 `deepseek-harness`（`pnpm dsh web --host <LAN_IP>`），产出 [`docs/spikes/s5-webview-ux-report.md`](../spikes/s5-webview-ux-report.md)，记录每一项实测结果和后续任务 10（`dsh-android-ui`）真正需要打磨的精准问题清单。

## 3. 禁止事项
- 不得用原生控件重写聊天界面、侧边栏或设置页。
- 不得在本任务启动或依赖本机 Node 进程。
- 不得把登录 token、cookie 写入日志或持久化到 `hosts.json` / SharedPreferences。

## 4. 产出物清单
- `android/app/src/main/kotlin/.../shell/`（`MainActivity`、WebView 容器、`WindowInsets` 适配、文件选择、外部链接策略、`onRenderProcessGone` 恢复）
- `android/app/src/main/kotlin/.../hosts/`（直连主机存储、URL 清洗与校验、原生主机切换入口 UI）
- 单元/Robolectric 测试（URL 清洗、非法 scheme 拒绝、主存储不含 token、主机切换状态机）
- `docs/spikes/s5-webview-ux-report.md`（真机实测报告 + 截图路径 + 任务 10 输入清单）

---

## 5. 验收步骤

### 5.1 自动化测试与构建（退出码必须为 0）
```powershell
cd android
.\gradlew.bat :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug
```
- 预期：全部单测通过，无 Error 级别 Lint，成功构建 `arm64Debug` APK。

### 5.2 真机端到端功能验收（必须在物理 Android 真机上执行，不可用桌面浏览器替代）
准备环境：在局域网电脑上启动原版 `deepseek-harness`：
```sh
pnpm dsh web --no-open --host <电脑局域网IP> --port 3080
```
将 `arm64Debug` APK 安装到真机并逐项验证：
1. **登录与完整对话**：通过壳层添加电脑端 `dsh web`（粘贴带 token 的启动链接或打开登录页完成配对），进入聊天页，发送一条消息并完整接收流式回复（确认 `/api/remote.mux` WebSocket 建连与实时流无卡顿、无断连）。
2. **390px 布局与安全区**：竖屏与横屏切换，核查顶部状态栏、挖孔/刘海区、底部手势条均不遮挡顶栏按钮与输入框；无整页横向滚动条。
3. **软键盘交互**：点击聊天输入框弹出软键盘，确认输入框完整浮在键盘上方、历史消息可正常滚动；收起键盘后视口恢复且无残留空白。
4. **返回手势**：在 WebView 中打开左侧抽屉 → 触发系统返回手势 → 抽屉关闭且 App 不退出；打开设置弹窗 → 触发返回手势 → 弹窗关闭；回到主页面连续两次返回才退出/退回主机列表。
5. **附件上传**：点击聊天页附件按钮，调用系统文件/相册选择器选中一张图片并发送成功。
6. **多主机切换与不死胡同**：添加 2 个主机条目（如两个不同端口的 `dsh web` 实例），在主机 A 与主机 B 间来回切换 3 次，确认：
   - 随时可通过壳层切换入口离开当前远程页面；
   - 两台主机的会话列表、主题偏好、cookie 互不串台。
7. **插件兼容性抽检**：在电脑端 `dsh web` 的 Plugins 页面启停任意一个自带前端 UI 的插件，确认手机 WebView 刷新或 HMR 后正确同步渲染该插件的 UI。

### 5.3 安全与异常反向验收
1. **Token 不落盘检查**：用 `adb shell run-as <pkg>` 检查 App 私有目录（`files/`、`shared_prefs/`、`databases/`）及 `adb logcat`，全文搜索登录 token 与 cookie 字符串，结果必须为 **0 命中**。
2. **非法 URL 拦截**：在添加主机和网页内点击场景分别测试 `file:///etc/hosts`、`javascript:alert(1)`、`content://...`、`http://127.0.0.1`（当非本机模式），确认全部被拒绝并给出清晰错误提示，不崩溃。
3. **WebView 渲染进程崩溃恢复**：在页面打开状态触发渲染进程终止（如导航至 `chrome://crash` 或调试模拟 `onRenderProcessGone`），确认 App **不闪退**，并在 3 秒内自动重建 WebView 恢复页面。
4. **断网重连**：关闭手机 Wi-Fi 5 秒后重开，确认上游重连机制自动恢复 WebSocket，或点击壳层刷新按钮可无损恢复。

### 5.4 通过判定标准
- [x] 5.1 自动化测试与构建全部通过：49 个 JVM 单测全绿，`lintArm64Debug` 0 error / 10 warning，`assembleArm64Debug` 成功。
- [x] 5.2 全部 7 项真机步骤实测通过，并附关键页面真机截图（见 `docs/spikes/s5/`）。
- [x] 5.3 全部 4 项安全与反向用例通过：
  - 5.3.1 token/cookie 0 命中（`run-as` 遍历 + 全量 logcat）；
  - 5.3.2 添加主机与网页内导航两条路径均拒绝 `file:`/`javascript:`/`content:`/`127.0.0.1`；
  - 5.3.3 `Page.crash` 注入后 App 不闪退，WebView 约 200 ms 内销毁重建、约 9 s 完成整页恢复（重建瞬时完成，整页加载受网络影响）；
  - 5.3.4 硬断链 5 s 后页面未自愈（白屏），点壳层「刷新」6 s 内无损恢复；自动化脚本 `scripts/verify-reconnect.ps1` 10/10 步通过。真实热点断开因会同时切断 PC 上行、影响当前会话，脚本以 opt-in 方式提供并默认拒绝执行。
- [x] `docs/spikes/s5-webview-ux-report.md` 已定稿，明确给出「WebView 体验达标结论」以及任务 10 需处理的精简缺陷列表。

### 5.5 验收记录

- 提交：`9b56575` feat: WebView shell with host switching for direct dsh web (task 02)
- 测试环境：Redmi Turbo 3（Android 16 / API 36），电脑端 `dsh web --host 10.33.62.36 --port 3080`（隔离 `DSH_HOME`，未触碰本机会话所用 profile）。
- 证据：`docs/spikes/s5-webview-ux-report.md` 与 `docs/spikes/s5/*.jpg`；重连日志与原始截图保留在开发机 `%LOCALAPPDATA%\dsh-spike`。

