# Android-dsh-instant 面向 Agent 的任务拆解总览

> 架构总纲见 [`docs/architecture-direction.md`](../architecture-direction.md)。
> 本文档定义全部 **11 个开发任务** 的先后顺序、并行轨道、依赖关系、复杂度评估与推荐模型档位。每个任务对应一份自包含的 `.md` 规范，末尾附有严格、完整的验收步骤。

## 1. 开发顺序与依赖图

```mermaid
flowchart TD
  T01["01 仓库骨架与协议契约"]
  T02["02 轨道B: WebView 极简壳与直连远程体验验证"]
  T03["03 轨道A: Android Node 24 编译与 Headless 验证"]
  T04["04 运行时打包与前台服务托管"]
  T05["05 本机回环认证与安全边界闭环"]
  T06["06 Android Profile 组装与插件管理器端到端"]
  T07["07 本机轻量 Shell 与 Android 沙箱 Provider"]
  T08["08 Android 原生能力接缝 ctx.android"]
  T09["09 内置远程主机插件与多传输隔离"]
  T10["10 增量手机 UI 适配插件 dsh-android-ui"]
  T11["11 可选 Linux 环境插件与 GitHub Release 发布"]

  T01 --> T02
  T01 --> T03
  T02 --> T04
  T03 --> T04
  T04 --> T05
  T05 --> T06
  T05 --> T08
  T06 --> T07
  T06 --> T09
  T02 --> T09
  T08 --> T09
  T06 --> T10
  T08 --> T10
  T07 --> T11
  T09 --> T11
  T10 --> T11
```

### 可并行窗口
1. **第一并行窗口（第 1 天即启动）**：`02`（轨道 B，快速验证真机 WebView 体验）与 `03`（轨道 A，攻克 Node 24 NDK 最高风险）完全独立，可同时派给两个 Agent。
2. **第二并行窗口**：`05` 完成后，`06` 与 `08` 可并行。
3. **第三并行窗口**：`06` 与 `08` 完成后，`07`、`09`、`10` 三条线可并行推进。

---

## 2. 任务清单、复杂度与模型分配建议

复杂度评级标准：
- **低**：结构明确、模板化工程为主，无跨层或系统级不确定性。
- **中**：单技术栈（Kotlin 或 TS）内有较多平台细节或状态交互，但接口清晰。
- **中高**：跨 Kotlin 与 Node/TS 双端协作，含 IPC 契约与权限/边界处理。
- **高**：涉及系统级限制（Android 生命周期/W^X/沙箱/网络隔离）、复杂构建或安全敏感边界。
- **极高**：涉及跨平台 C++/NDK 工具链编译、上游底层机制排雷或高危安全/网络架构决策，失败会直接影响后续全部任务。

| 顺序 | 任务文档 | 目标摘要 | 依赖 | 复杂度 | 复杂度来源 | 推荐模型档位 |
|---:|---|---|---|---|---|---|
| 01 | [`01-repo-scaffold-and-contracts.md`](./01-repo-scaffold-and-contracts.md) | 仓库骨架、Gradle + pnpm workspace、IPC/认证/主机清单 Schema 与 CI 基础（SHA 钉死） | 无 | **低** | 工程脚手架与清晰 Schema 定义 | 轻量快模型 / 中等主力 |
| 02 | [`02-webview-shell-and-remote-direct-spike.md`](./02-webview-shell-and-remote-direct-spike.md) | **轨道 B**：极简 Kotlin WebView 壳直连电脑端 `dsh web`，验收 S5（390px、安全区、键盘、返回键、WebSocket）与壳层主机切换入口 | 01 | **中** | Android `WindowInsets`/IME/WebView 细节适配 | 中等主力 |
| 03 | [`03-android-node24-runtime-spike.md`](./03-android-node24-runtime-spike.md) | **轨道 A**：按 Termux 配方 NDK 编 Node 24 arm64（含 sqlite/zstd）、静态 `bash`/`rg`/`busybox`、`process.platform==='android'` 排雷、真机跑通 headless（S1/S2/S3） | 01 | **极高** | NDK 交叉编译、V8/Node 构建补丁、Android W^X 与动态链接排错 | **顶级强推理** |
| 04 | [`04-runtime-packaging-and-foreground-service.md`](./04-runtime-packaging-and-foreground-service.md) | `dsh` 生产依赖 + 内置 `pnpm` 打包与原子增量升级、`specialUse` 前台服务托管、并行冷启动加载页、WebView 渲染进程回收与脱敏日志流（S6/S7） | 02, 03 | **高** | Android 14+ 前台服务、原子事务升级、进程保活与并发状态机 | 强推理 / 主力高配 |
| 05 | [`05-android-auth-and-loopback-bridge.md`](./05-android-auth-and-loopback-bridge.md) | `dsh-android-auth` 插件（`ctx.connection.authentication`）、私有 IPC 一次性凭据、`HttpOnly` Cookie 注入与清理、全路由认证与 URI 安全基线（A-01/A-02/A-04） | 04 | **高** | 安全关键路径：认证、同机跨 App 攻击面、Cookie 与 IPC 隔离 | **顶级强推理** |
| 06 | [`06-android-profile-and-plugin-manager-e2e.md`](./06-android-profile-and-plugin-manager-e2e.md) | `android` profile + `dsh-android-app` bundle 组装（零 fork）、内存/启动裁剪、launcher 注入 `pnpm` + `copy` 模式、真机端到端安装并热重载前后端第三方插件（核心里程碑） | 05 | **高** | Cordis 分层组合、运行时模块解析、HMR 与 W^X 下 pnpm 执行 | 强推理 / 主力高配 |
| 07 | [`07-android-shell-and-sandbox-providers.md`](./07-android-shell-and-sandbox-providers.md) | 接入静态 `bash`/`rg`/`busybox` 的 `ctx.shell`、Android `ctx.sandbox` backend（fail-closed + 审批升级流）、整理上游 `android` 平台 PR 清单（S4） | 06 | **高** | `dsh-sandbox` 严格安全契约、Landlock 探测与进程树清理 | 强推理 / 主力高配 |
| 08 | [`08-android-capability-seam.md`](./08-android-capability-seam.md) | `ctx.android` 能力接缝：Host 服务定义 + 私有 IPC + Kotlin 原生能力（通知、分享/深链安全校验、SAF、相机/扫码、剪贴板），供任意插件复用 | 05 | **中高** | 双端 IPC 协议、Android 权限/SAF/URI 攻击面防御 | 中等主力 / 强推理 |
| 09 | [`09-remote-hosts-plugin-and-transports.md`](./09-remote-hosts-plugin-and-transports.md) | 内置 `dsh-android-remote-hosts` + 精简 `android-client` profile、扫码/链接/配对、`ctx.remoteTransport`（`direct` 免起 Node + `ssh-tunnel` 独立 `127.0.1.x` 隔离，S8） | 02, 06, 08 | **高** | 多主机 origin/cookie 隔离、SSH 隧道生命周期、零本地 Node 冷启动分支 | **顶级强推理** |
| 10 | [`10-android-ui-polish-plugin.md`](./10-android-ui-polish-plugin.md) | 薄层增量 `dsh-android-ui`（不替换 `ui-layout`/`ui-sidebar`）：返回手势联动 `ctx.layout` 栈、安全区/键盘 CSS 兜底、触屏微调与多插件 slot 兼容性回归 | 06, 08 | **中** | Cordis Client 插件、React/CSS 响应式与返回栈状态协调 | 中等主力 |
| 11 | [`11-optional-linux-userland-plugin-and-release.md`](./11-optional-linux-userland-plugin-and-release.md) | 可选 `dsh-android-linux-userland` 插件（按需下载 rootfs + PRoot/tawc，替换 `ctx.fs`/`ctx.subprocess`/`ctx.shell`）+ GitHub Release 签名流水线、更新检查与全量真机验收 | 07, 09, 10 | **高** | PRoot/tawc 集成、签名发布与端到端全量真机回归 | 强推理 / 主力高配 |

---

## 3. 所有 Agent 必须遵守的公共红线

1. **禁止 fork 上游**：不得修改 `C:\Users\33434\Documents\GitHub\deepseek-harness` 内的任何文件；若确认缺失扩展点或平台判断问题，写入 `docs/upstream-prs.md` 记录复现与最小改法，并由本仓库用 bundle/plugin 绕开或等待合入。
2. **禁止破坏 `everything-is-a-plugin`**：不得为省事在 Kotlin 层硬编码替代官方 Web 界面，也不得发明独立于 Cordis/`dsh.client` 的私有 UI DSL。
3. **凭据与隐私红线**：不得将完整 API Key、Token、Cookie、登录链接写入日志、诊断包、SharedPreferences 明文或暴露给 WebView JS。
4. **验收不得注水**：每个任务结尾的「验收步骤」必须逐条执行并保留真实命令输出或真机截图/录屏证据；桌面单测通过**不能替代**标注为「真机验证」的步骤。
5. **不越界改动**：每个 Agent 仅在当前任务声明的目录与契约范围内修改；若发现前置任务契约缺陷，先显式记录并上报，不静默破坏接口。
