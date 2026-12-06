# DeepSeek Harness → Android 移植：架构方向定稿

> 本文档是 `Android-dsh-instant` 项目的总架构约束。所有开发任务见 [`docs/tasks/README.md`](./tasks/README.md)。
>
> 参考上游仓库：`C:\Users\33434\Documents\GitHub\deepseek-harness`（只读参考，**禁止 fork**）
> 经验参考仓库：`C:\dsh go`（仅参考 Android 运行时、前台服务、PRoot/tawc 与安全审计教训，不复用 Flutter UI、JSON 视图协议和引擎补丁）

## 1. 核心目标与不变量

将 `deepseek-harness` 移植到 Android，**完整保留 `everything-is-a-plugin` 原生特征**——第三方插件在手机上能够和桌面版一样自由调整前端页面、复用或新增后端能力。

必须守住的四条不变量：

1. **同一棵 Cordis 树、零 fork**：手机端通过 `android` / `android-client` profile 在上游 `dsh-base` + `dsh-web-app` 之上叠加 `dsh-android-app` bundle 和 patch 组成；**禁止 fork 上游代码或维护引擎 diff 补丁**。缺失的扩展点或 `android` 平台识别整理为上游 PR。
2. **同一张 Web 插件表**：第三方插件的 `exports["./client"]` bundle 通过 `/plugins` 路由加载，slot、Component Factory 与 HMR 与桌面完全一致。
3. **Plugin Manager 端到端可用**：手机上可通过 Plugin Manager 安装、启用、停用、热重载、卸载纯 JS 插件。
4. **原生能力即 seam**：Android 特有能力（通知、分享、SAF、相机/扫码、剪贴板等）通过 Cordis 服务 `ctx.android` 暴露，第三方插件可 `ctx.inject(['android'])` 复用或替换。

## 2. 总体架构（路线 B：薄壳 + WebView + 原生 Node 24 Host）

```mermaid
flowchart TD
  subgraph APK["Android App (Kotlin 薄壳)"]
    Shell["Activity: WindowInsets 安全区, adjustResize 键盘, 返回键路由, 主机切换入口, 分享/通知/相机"]
    WV["单个 WebView: 并行加载本地加载页 -> 切入完整 dsh Web Client 与全部 dsh.client 插件"]
    FGS["独立进程前台服务 (specialUse): 托管 Node 24 Host"]
  end
  subgraph Host["Node 24 Host: dsh --profile android"]
    Base["dsh-base + dsh-web-app (上游原样, 关 office-kit, sqlite 延迟加载)"]
    AndroidBundle["dsh-android-app bundle: 认证 Provider, 精简 patch, 增量 UI 插件"]
    Seam["ctx.android 能力接缝: 通知, 分享, SAF, 相机/扫码, 剪贴板"]
    RH["dsh-android-remote-hosts: 主机列表 + ctx.remoteTransport 接缝"]
  end
  subgraph Exec["执行环境 Provider (通过 seam 可替换)"]
    Local["默认轻量: jniLibs 内置静态 bash + ripgrep + 精简 busybox"]
    Linux["可选插件 dsh-android-linux-userland: 按需下载 rootfs + PRoot/tawc"]
    SSH["上游已有 ssh provider: 远程执行"]
  end
  Shell --> WV
  WV -- "本机回环 127.0.0.1:随机端口 + HttpOnly Cookie (HTTP & WebSocket)" --> Host
  WV -. "直连远程主机: 直接访问远程 origin (免启动本机 Node)" .-> RemoteDirect["远端原版 dsh web (直连)"]
  WV -. "隧道远程主机: 独立回环 IP 127.0.1.x (天然隔离 origin/cookie)" .-> RH
  FGS --> Host
  Seam -- "本机私有 IPC" --> Shell
  Host --> Exec
```

## 3. 已定核心决策

| 编号 | 决策项 | 最终方案 |
|---|---|---|
| D1 | 主界面 | **单个 WebView** 跑完整官方 Web 客户端；复用上游自带 390px 响应式布局，安全区与键盘在 Kotlin 壳层处理，UI 插件 `dsh-android-ui` 只做薄层增量，**不替换 `ui-layout`/`ui-sidebar`** |
| D2 | 本机执行环境 | **默认轻量**：`jniLibs` 内置静态 `bash` + `ripgrep` + 精简 `busybox`（改名 `lib*.so` 合规 W^X，约 5～8 MB）；**可选插件**按需下载 Linux rootfs + PRoot/tawc |
| D3 | 与上游关系 | **零 fork**：仅叠 bundle、patch 与插件；需要上游改动时记录 PR 清单并提交上游 |
| D4 | 分发渠道 | **GitHub Release**（自签名 APK、CI 钉死 40 位 commit SHA、内置版本更新检查），targetSdk 紧跟最新 Android 版本 |
| D5 | 远程主机 | **壳层切换入口 + 内置插件 `dsh-android-remote-hosts`**：`direct` 直连免代理且免起本机 Node；`ssh-tunnel`（及未来 `relay`/`WebRTC` 插件）分配独立 `127.0.1.x` 回环 IP 隔离 origin/cookie；远端原版 `dsh web` 无需安装任何额外插件 |
| D6 | 启动与资源 | WebView 本地加载页与 Node 前台服务**并行冷启动**；关闭 `office-kit`、`session-query-sqlite` 设为 `openAt: 'first-search'`、配 `--max-old-space-size`；WebView 渲染进程设为低优先级可回收以保后端 Agent 回合不断 |
| D7 | 安全红线 | 回环认证用私有 IPC 一次性凭据 + `HttpOnly; SameSite=Strict` cookie，启动清旧 cookie，受保护路由缺省拒绝；所有外部 Intent/深链/分享拒绝 `file://`、拒绝含 `@`/`userInfo` 的 `content://`、查不到 provider 即拒绝；日志与诊断包严格脱敏 |
| D8 | 推进策略 | **双线并行验证**：轨道 A 按 Termux 配方攻克 Node 24 NDK 交叉编译；轨道 B 第 1 天先起极简 Kotlin WebView 壳直连电脑端 `dsh web` 验证移动端体验 |

## 4. 关键风险清单（Spike 编号索引）

- **S1**：NDK 交叉编译 Node 24 arm64（保留内置 `sqlite` 与 `zstd`）、`--expose-internals` / `node-addon-require-builtin`、`process.platform === 'android'` 全量依赖树扫描。
- **S2**：targetSdk ≥ 29 W^X 合规执行（`nativeLibraryDir`）、launcher 注入内置 `pnpm` + `pnpm_config_package_import_method=copy`、纯 JS 插件安装与热重载。
- **S3**：依赖树原生 `.node` 模块盘点与 Android 侧边界（`node-addon-system` 等）。
- **S4**：Android `ctx.sandbox` backend（应用 UID 隔离 + 策略边界 + fail-closed 契约）。
- **S5**：真机 WebView 体验验收（390px 布局、输入法、安全区、返回手势、WebSocket、滚动性能）。
- **S6**：Android 14+ `specialUse` 前台服务保活、Doze、WebView 渲染进程回收重连与 JSONL 崩溃恢复。
- **S7**：中端机内存占用与冷启动耗时基线。
- **S8**：不同品牌真机上 `127.0.1.x` 多回环 IP 绑定与 WebView 存储/cookie 隔离验证。
