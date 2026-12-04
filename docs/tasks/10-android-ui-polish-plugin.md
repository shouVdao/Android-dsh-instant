# 任务 10：薄层增量手机 UI 插件 `dsh-android-ui`

- **开发顺序**：第 10 步（可与任务 07、09 并行）
- **前置依赖**：任务 06（`android` profile 与 Client 插件加载）、任务 08（`ctx.android`）
- **复杂度**：**中**（标准 Cordis Client 插件，围绕上游 `ctx.layout` 与 CSS 响应式做增量适配，范围收窄清晰）
- **推荐模型**：中等主力模型
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：D1、不变量 2）与任务 02 产出的 [`docs/spikes/s5-webview-ux-report.md`](../spikes/s5-webview-ux-report.md)；参考上游 [`packages/client/ui-layout/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/client/ui-layout/README.md)、[`packages/client/ui-responsive/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/client/ui-responsive/README.md) 与 [`.agents/skills/dsh-responsive-ui/SKILL.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/.agents/skills/dsh-responsive-ui/SKILL.md)

---

## 1. 任务目标

根据任务 02 真机打分报告（`s5-webview-ux-report.md`）记录的实际缺口，交付一个**极薄的增量适配 Client 插件** `@dsh-instant/dsh-android-ui`，把本机模式下的移动端手感打磨到位，同时**绝对不替换上游 `ui-layout` / `ui-sidebar`**，保证 100% 兼容上游迭代与所有第三方前端插件的 slot。

## 2. 核心设计要求

### 2.1 核心原则：只做增量，不重写官方组件
- **禁止** fork 或整体替换 `ui-layout`、`ui-sidebar`、`ui-chat`、`ui-conversation`；
- 仅通过 Cordis Client 公开接口（`ctx.layout`、`ctx.slots`、`ctx.locale`、`useMediaQuery`/`useMobile`）与带作用域的增量 CSS（受 `@media (pointer: coarse)` 与 Android WebView 标记门控，桌面浏览器访问时不生效）实现适配。

### 2.2 具体适配项（以 `s5-webview-ux-report.md` 为准，包含但不限于以下必做项）
1. **精确返回手势栈联动（对接任务 02 壳层预留接口）**：
   - 注册轻量 `window.__DSH_ANDROID_BACK__` 处理器（仅消费返回事件，不暴露任何敏感能力或凭据）；
   - 按严格优先级逐层关闭：
     1. 顶层模态对话框 / 弹出菜单 / 审批弹窗；
     2. 全屏或展开的右侧面板（调用 `ctx.layout.closeRightbar()`）；
     3. 打开的左侧导航抽屉（调用 `ctx.layout.toggleSidebar()`）；
     4. 非对话全局面板（如 Settings / Plugins 页 → 调用 `ctx.layout.selectPanel(null)` 回到对话页）；
     5. 已处于根对话页 → 返回 `false` 交还给 Kotlin 壳层执行二次返回退出确认。
2. **安全区与软键盘 CSS 变量兜底**：
   - 将壳层上报的安全区与键盘状态映射为 CSS 自定义属性（如 `--dsh-android-inset-top/bottom`），修正任何 `position: fixed` 浮层、全屏弹窗或底部输入栏在极端机型（挖孔屏、折叠屏、第三方输入法浮动模式）下的遮挡或跳动。
3. **触控与手势微调**：
   - 修复 `s5-webview-ux-report.md` 中列出的具体移动端触控问题（例如过小点击热区补足至 ≥ 44 CSS px、按上游约定保留 `data-dsh-adapt="off"` 退出机制、防止长代码块/宽表格撑破 390px 视口引发整页横滑、代码块水平滚动不误触系统返回手势）；
   - 可选的轻量触觉反馈（`ctx.android.haptics`，在用户开启时对发送消息、长按菜单、审批确认给轻震动）。
4. **所有文案遵循 locale 规范**：新增的任何 UI 文案（若涉及）同时提供中英文并走 `ctx.locale`，禁止硬编码字符串。
5. **可卸载性验证**：本插件本身也是普通 Cordis 插件，在 Plugins 页面停用后所有样式与返回拦截必须通过 `ctx.effect` 彻底卸载，恢复原始 Web 行为。

## 3. 禁止事项
- 不得替换 `ui-layout` 或 `ui-sidebar` 导致上游新版本 slot 失效。
- 不得通过 `window.__DSH_ANDROID_*` 向页面 JS 暴露任意原生文件读写、Shell 执行或凭据读取接口。
- 不得破坏桌面浏览器打开手机共享出来的 Web 页面时的桌面排版（必须在非 Android 环境下零副作用）。

## 4. 产出物清单
- `packages/dsh-android-ui/`（标准 `dsh.client` 插件 + CSS + 单元/jsdom 测试）
- Kotlin 壳层对接 `window.__DSH_ANDROID_BACK__` 协议（并保留远程原版主机无此桥接时回退到 `Escape` 的逻辑）
- 更新 `packages/bundle-android-app/cordis.patch.yml` 挂载 `@dsh-instant/dsh-android-ui`

---

## 5. 验收步骤

### 5.1 自动化测试（退出码必须为 0）
```powershell
pnpm --filter @dsh-instant/dsh-android-ui run typecheck
pnpm --filter @dsh-instant/dsh-android-ui run test
cd android
.\gradlew.bat :app:testArm64DebugUnitTest :app:assembleArm64Debug
```
单测必须覆盖：
1. 返回栈 5 级优先级的逐级消耗顺序（弹窗 → 右栏 → 抽屉 → 全局面板 → 交还壳层）；
2. 非 Android UA / 细指针环境下插件零样式污染；
3. 插件 dispose/unload 后移除全部 DOM 监听、CSS 注入与全局回调，无内存泄漏。

### 5.2 真机端到端体验验收（物理 arm64 真机）
对照任务 02 的 `s5-webview-ux-report.md` 逐项复测并确认全部关闭：
1. **5 级返回手势实测**：
   - 打开「对话 → 右侧文档预览/文件栏 → 弹窗」后连续触发系统返回手势，确认依次关闭：弹窗 → 右栏 → 回到对话 → 再次返回才提示退出；
   - 打开「左侧抽屉 → Plugins 页面」后按返回，确认回到对话页而不直接退出 App。
2. **宽表格 / 长代码块 / 软键盘回归**：
   - 在 390px 竖屏对话中渲染超宽 Markdown 表格与长代码块，确认表格/代码块内部可横向滚动，**整页不出现横向滚动条**；
   - 在代码块内左右滑动不误触发退出或错位；
   - 切换系统浅色/深色主题、旋转横竖屏、反复弹收软键盘（含系统自带与第三方输入法），确认无遮挡、无输入跳动、滚动位置稳定。
3. **第三方前端插件零冲突验证**：
   - 同时启用任务 06 的 `plugin-e2e-canary`（含自定义 `main` 面板与聊天页 slot 组件）以及至少 1 个注册 `shell.overlay` 或 `sidebar.right.pane.tab` 的测试插件；
   - 确认所有第三方插件的 slot 正常渲染、点击响应、返回手势可正常退出其面板。
4. **插件可热关闭验证**：在 Plugins 页面关闭 `dsh-android-ui`，确认无报错、页面退回基础壳层 `Escape` 行为；重新启用后精确返回栈立即恢复。

### 5.3 通过判定标准
- [ ] 5.1～5.2 全部通过，`s5-webview-ux-report.md` 中列出的全部 P0/P1 体验问题已验证解决并更新状态。
- [ ] 上游 `ui-layout` 与 `ui-sidebar` 保持原样未替换。
