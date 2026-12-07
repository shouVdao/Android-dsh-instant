# Android-dsh-instant

**中文** | [English](README.en.md)

**DeepSeek Harness (`@deepseek-ai/dsh`) 的零 Fork Android 移植**——以 **Kotlin 薄壳 + 单个 WebView + Android 原生 Node 24 Host** 完整保留上游 **`everything-is-a-plugin`** 原生架构。

在手机上运行的是与桌面版**同一棵 Cordis 插件树、同一张 Web 插件表（`dsh.client`）、同一个 Plugin Manager**：第三方插件无需为移动端重写受限 DSL，即可自由扩展前端页面（Slot / 面板 / 视图），并复用或新增后端服务与工具。

---

## 核心特性

- **完整保留 `everything-is-a-plugin`**：在手机 Web UI 的 **Plugins** 页面直接安装、热重载（HMR）、停用、卸载包含前后端双面的纯 JS 插件（免重启 App 或 Node 进程）。
- **零 Fork 紧跟上游**：不修改上游 `@deepseek-ai/dsh` 源码、不维护引擎 diff 补丁；通过标准 `android` / `android-client` profile 在 `@deepseek-ai/dsh-base` 与 `@deepseek-ai/dsh-web-app` 之上叠加 bundle、patch 与插件实现。
- **Android 原生 Node 24 运行时（免 Root、免 PRoot、合规 W^X）**：NDK 交叉编译 `arm64-v8a` Node `24.23.0`（保留内置 `node:sqlite` 与 `node:zlib` Zstd）与静态轻量工具链（`bash`、`rg`、`busybox`），以 `lib*.so` 随 `jniLibs` 分发，兼容 `minSdk = 29` / `targetSdk = 35`。
- **手机原生能力即 Cordis Seam（`ctx.android`）**：通知、系统分享接收、SAF 文件选择、相机二维码扫描、剪贴板与触觉反馈全部暴露为标准 Cordis 服务，任意第三方插件只需注入 `android` 即可复用。
- **远程主机开箱即用（`dsh-android-remote-hosts`）**：
  - **直连模式（`direct`）**：支持扫上游 QR 码、粘贴链接或设备配对直接访问原版电脑 `dsh web`，**不经本地代理、纯连直连主机时免启动本机 Node**，远端无需安装任何手机专用插件。
  - **SSH 隧道与可插拔传输（`ctx.remoteTransport`）**：每台隧道主机分配独立 `127.0.1.x` 回环 IP，彻底隔离 origin、Cookie 与 `localStorage`；附带精简 `android-client` profile（不加载 Agent 循环与工具集）。
  - **壳层主机切换器**：切入任意远程页面后仍可随时通过 Kotlin 原生切换入口回到本机或其他主机。
- **薄层增量移动端 UI（`dsh-android-ui`）**：复用上游自带 390px 响应式布局，不替换 `ui-layout` / `ui-sidebar`；仅在壳层处理 `WindowInsets` 安全区与 `adjustResize` 键盘，并以可卸载的增量插件提供 5 级返回手势栈联动与触屏细节微调。
- **可选完整 Linux 环境（`dsh-android-linux-userland`）**：默认 APK 保持轻量不内置 rootfs；重度开发用户可在插件页按需下载 Alpine `arm64` rootfs（强制 SHA-256 校验，通过 `tawcroot` 接入 `ctx.shell` seam），支持 `python3`、`git`、`bash` 与一键清理释放空间。
- **独立进程前台服务与并行冷启动**：WebView 离线加载页与 `:host` 前台服务（Android 14+ `specialUse`）并行启动；内存吃紧时系统优先回收 WebView 渲染进程并自动重连，保障后台 Agent 回合不中断。

---

## 架构总览

```mermaid
flowchart TD
  subgraph APK["Android App (Kotlin 薄壳, targetSdk 35)"]
    Shell["Shell & UI: WindowInsets 安全区, adjustResize 键盘, 返回手势, 主机切换器, 分享/通知/扫码/更新"]
    WV["单个 WebView: 离线加载页 -> 完整 dsh Web Client 与全部 dsh.client 插件"]
    FGS["独立进程前台服务 (:host, specialUse): 托管 Node 24 Host"]
  end
  subgraph Host["Node 24.23.0 Host (dsh --profile android / android-client)"]
    Base["上游原版 @deepseek-ai/dsh (dsh-base + dsh-web-app, 零 Fork)"]
    Bundle["@dsh-instant/dsh-android-app: 认证, 裁剪 patch, 增量 UI"]
    Seam["ctx.android 能力接缝: 通知, 分享, SAF, 扫码, 剪贴板, 震动"]
    RH["dsh-android-remote-hosts + ctx.remoteTransport 接缝"]
  end
  subgraph Exec["执行环境 Provider (通过 seam 可替换)"]
    Local["默认轻量: jniLibs 静态 bash + ripgrep + busybox + dsh-sandbox-android"]
    Linux["可选插件: dsh-android-linux-userland (Alpine arm64 rootfs + tawcroot)"]
    SSH["上游 ssh provider: 远程执行"]
  end
  Shell --> WV
  WV -- "本机 127.0.0.1:随机端口 + HttpOnly Cookie (HTTP & WebSocket)" --> Host
  WV -. "直连远程主机: 直接访问远程 origin (免起本机 Node)" .-> RemoteDirect["远端原版 dsh web"]
  WV -. "隧道远程主机: 独立回环 IP 127.0.1.x (隔离 origin/cookie)" .-> RH
  FGS --> Host
  Seam -- "应用私有 Unix Socket IPC" --> Shell
  Host --> Exec
```

详细架构决策（D1–D8）见 [docs/architecture-direction.md](docs/architecture-direction.md)。

---

## 仓库结构

### Node / TypeScript 工作区（`packages/` & `examples/`）

| 路径 | 包名 | 职责 |
| --- | --- | --- |
| `packages/android-protocol` | `@dsh-instant/android-protocol` | Shell ↔ Host 共享 JSON Schema 与校验器（认证握手、能力 IPC 信封、主机注册表） |
| `packages/bundle-android-app` | `@dsh-instant/dsh-android-app` | 完整本机 `android` profile 组合层（叠在 `dsh-base` + `dsh-web-app` 之上，关 `office-kit`、延迟 SQLite 索引） |
| `packages/bundle-android-client` | `@dsh-instant/dsh-android-client` | 精简 `android-client` profile（无 Agent 循环/工具集/LLM，专供隧道远程主机） |
| `packages/dsh-android-auth` | `@dsh-instant/dsh-android-auth` | Cordis `AuthenticationProvider` 与一次性私有 IPC 凭据握手 |
| `packages/dsh-android` | `@dsh-instant/dsh-android` | `ctx.android` 能力接缝 Service Definition（纯类型与错误契约） |
| `packages/dsh-android-bridge` | `@dsh-instant/dsh-android-bridge` | `ctx.android` Service Provider（经私有 IPC 桥接 Kotlin 原生能力） |
| `packages/dsh-android-notifications` | `@dsh-instant/dsh-android-notifications` | 默认内置 Consumer：后台 Agent 回合结束或等待审批时发送系统通知 |
| `packages/dsh-android-shell` | `@dsh-instant/dsh-android-shell` | Android 轻量 Shell 适配（静态 `bash`/`rg`/`busybox` PATH 与进程组清理） |
| `packages/dsh-sandbox-android` | `@dsh-instant/dsh-sandbox-android` | Android `ctx.sandbox` Provider（支持 Landlock 探测与 fail-closed / 审批升级契约） |
| `packages/dsh-remote-transport` | `@dsh-instant/dsh-remote-transport` | 可插拔传输接缝 `ctx.remoteTransport` 与 `127.0.1.x` 确定性回环 IP 分配器 |
| `packages/dsh-android-remote-hosts` | `@dsh-instant/dsh-android-remote-hosts` | 内置远程主机插件（Host + Client），内置 `direct` 与 `ssh-tunnel` 传输 |
| `packages/dsh-android-ui` | `@dsh-instant/dsh-android-ui` | 薄层增量 WebView UI 插件（5 级返回手势栈、安全区/键盘 CSS 变量与触屏微调） |
| `packages/dsh-android-linux-userland` | `@dsh-instant/dsh-android-linux-userland` | 可选按需下载 Linux 环境插件（Alpine `arm64` rootfs + `tawcroot`） |
| `examples/plugin-e2e-canary` | `@dsh-instant/plugin-e2e-canary` | 零特权第三方双面示例插件（前端侧栏面板/插槽 + 后端工具/路由 + `ctx.android` 复用） |

### Android 工程与构建工具

| 路径 | 职责 |
| --- | --- |
| `android/app/src/main/java/dev/dshinstant/app/` | Kotlin 薄壳，按模块分为 `shell/`、`runtime/`、`security/`、`bridge/`、`capability/`、`hosts/`、`ui/`、`update/` |
| `runtime-builder/` | Node 24 NDK 构建、静态工具链构建、Alpine rootfs/`tawcroot` 构建与 `@deepseek-ai/dsh` 确定性运行时打包脚本（见 [runtime-builder/README.md](runtime-builder/README.md)） |
| `tooling/` | Schema 同步（`sync-schemas.mjs`）、CI 40 位 SHA 门禁（`check-workflows.mjs`）、Release APK 安全门禁（`verify-release-apk.mjs`）与发布元数据生成 |
| `docs/` | 架构定稿（[architecture-direction.md](docs/architecture-direction.md)）、发布手册（[release.md](docs/release.md)）与上游问题清单（[upstream-prs.md](docs/upstream-prs.md)） |

---

## 环境要求

- **Node.js**：`^24.22.3 || >=26.13.1`（`pnpm@11.28.5`）
- **JDK**：17+（CI 使用 Temurin 25）
- **Android SDK**：Platform 35（`compileSdk = 35`、`targetSdk = 35`、`minSdk = 29`）
- **Android NDK**：仅从源码重编 Node 24 / 静态工具链 / `tawcroot` 时需要（`r28` / `28.2.13676358`）
- **目标设备**：Android 10+（API 29+）`arm64-v8a` 真机（另提供 `x86_64` flavor 供模拟器调试）

---

## 快速开始（本地开发与构建）

### 1. 安装依赖与运行工作区验证

```bash
pnpm install
pnpm run build
pnpm run verify
```

`pnpm run verify` 会依次执行：
- `pnpm run typecheck`（全工作区严格 TypeScript 检查）
- `pnpm run test`（全部包的单元测试）
- `pnpm run test:tooling`（工作流检查器与 APK 门禁测试）
- `pnpm run check:schemas`（校验 Android 镜像 Schema 未漂移）
- `pnpm run check:workflows`（校验 `.github/workflows/` 所有 Action 均钉死 40 位 SHA、具备最小权限与超时）

### 2. 打包 Android 运行时资产

```bash
# 打包 arm64-v8a 的 @deepseek-ai/dsh 生产依赖树与内置 pnpm
node runtime-builder/pack-dsh.mjs --abi arm64-v8a

# 离线复核已生成的运行时归档与 manifest
node runtime-builder/pack-dsh.mjs --abi arm64-v8a --verify
```

> 仅调试 Kotlin 壳层与直连远程主机时，可跳过本步骤直接编译 `arm64Debug` APK；但构建 `Release` APK 时 Gradle 会强制要求运行时归档存在。
> 若需同时生成可选 Linux 环境独立资产，执行：
> ```bash
> python runtime-builder/linux-userland/build-tawcroot.py --abi arm64-v8a
> python runtime-builder/linux-userland/build-rootfs.py --abi arm64-v8a
> ```

### 3. 构建与测试 Android APK

```bash
cd android

# Debug 单测、Lint 与 arm64 Debug APK
./gradlew :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug

# Release 签名构建（需先按 docs/release.md 配置 android/key.properties 或 DSH_RELEASE_* 环境变量）
./gradlew :app:testArm64ReleaseUnitTest :app:lintArm64Release :app:assembleArm64Release \
  -PdshVersionName=0.1.0 -PdshVersionCode=2
```

### 4. 执行 Release APK 安全与体积门禁

```bash
node tooling/verify-release-apk.mjs android/app/build/outputs/apk/arm64/release/app-arm64-release.apk
```

完整签名密钥管理、CI 自动发版与故障回滚流程见 [docs/release.md](docs/release.md)。

---

## 为 Android-dsh-instant 编写插件

任何标准的 `deepseek-harness` 纯 JS 插件（带 `dsh.bundle` 和/或 `dsh.client`）都可以直接通过手机上的 **Plugins** 页面安装运行。

若希望插件在手机端额外复用原生能力，或扩展远程主机传输方式，可直接注入以下两个内置 Cordis 服务（参考 [examples/plugin-e2e-canary](examples/plugin-e2e-canary)）：

```ts
// 复用手机原生能力（仅在 Android Host 存在时激活，桌面端自动忽略）
export function apply(ctx) {
  ctx.inject(['android'], (androidCtx) => {
    // 发送系统通知 / 触发震动 / 扫码 / 接收系统分享 / SAF 文件选择
    void androidCtx.android.haptics.impact('light');
  });
}
```

- **`ctx.android`**（定义于 `@dsh-instant/dsh-android`）：提供 `notifications`、`share`、`files`、`camera.scanQr`、`clipboard`、`haptics`、`device` 等能力，均支持 `AbortSignal` 取消与标准 `AndroidCapabilityError`。
- **`ctx.remoteTransport`**（定义于 `@dsh-instant/dsh-remote-transport`）：可通过 `register(kind, provider)` 注册新的远程传输协议（如自定义中继、WebRTC 或内网穿透），并复用内置 `LoopbackAllocator` 获取独立的 `127.0.1.x` 隔离回环 IP。

---

## 安全模型

- **回环认证隔离**：本机 Host 仅绑定 `127.0.0.1` 随机端口；每次启动由 Kotlin 生成 256-bit 随机凭据，通过仅当前应用 UID 可访问的私有 Unix Socket 交付 Host，并在加载前通过 `CookieManager` 写入 `HttpOnly; SameSite=Strict` Cookie（启动即清旧 Cookie）。凭据不经 URL、argv、环境变量或日志传输；同机未授权进程访问回环端口一律返回 `HTTP 401`。
- **外部输入 fail-closed（`SafeUriPolicy`）**：所有外部 Intent、系统分享与深链严格拒绝 `file://`、拒绝含 `@` / `userInfo` 的 `content://`、拒绝无法解析 provider 或指向本应用自身 provider 的 URI，并对导入文件实施流式硬上限。
- **数据与工作区隔离**：运行时代码目录（`runtime/current/`）与用户数据目录（`dsh-home/`）分离，原子升级不触碰用户会话与插件；Agent 默认工作区与 `dsh-home/` 隔离；可选 Linux guest 显式屏蔽 `dsh-home/.env` 与宿主敏感环境变量。
- **自更新完整性**：App 内更新检查仅访问固定 HTTPS `latest.json`，强制校验 **SHA-256**、单调递增 `versionCode` 与**签名证书指纹一致**后才通过只读 `FileProvider` 交由系统安装器确认安装。
- **CI 供应链安全**：所有 GitHub Actions `uses:` 均钉死为 40 位完整 commit SHA，并由 `pnpm run check:workflows` 持续守护。

---

## 真机实测基线

在物理 `arm64-v8a` 手机（Android 16 / API 36，Release 签名包 `debuggable=false`、`targetSdk=35`，上游 `@deepseek-ai/dsh@0.2.3-alpha.3` + Node `24.23.0`）上实测：

| 指标 | 实测结果 |
| --- | --- |
| Release APK 体积（`arm64-v8a`，零 Linux rootfs） | **105.78 MiB** |
| 可选 Linux rootfs 独立资产（Alpine 3.21.3 `arm64`） | **21.34 MiB**（按需下载，解压占用 ~69.8 MiB，可一键清理） |
| 首次安装解压 + Node 24 就绪 | **13.16 s** |
| 常规冷启动（强杀重开至 Host ready） | **4.83 s**（Activity 启动 `317 ms`） |
| 内存占用（`dumpsys meminfo` / `ps`） | UI/WebView PSS `155.8 MB`；`:host` PSS `15.6 MB`；Node RSS `184.1 MB`（`--max-old-space-size=320`） |
| 纯直连远程主机冷启动 | 跳过本机 Node 启动（0 个本机 Node 进程） |

---

## 已知边界与上游协作

- **第三方原生 `.node` 插件**：受 Android 10+ W^X 与应用私有目录 `dlopen` 策略限制，手机端 Plugin Manager 面向纯 JS 插件；需要完整原生工具链的场景推荐使用可选的 `dsh-android-linux-userland` 插件或连接远程主机。
- **上游 PR 计划**：本项目坚持零 Fork；开发过程中定位到的若干 `process.platform === 'android'` 适配点（如 `dsh-app-boot`、`node-addon-system` `flock`、AOSP SELinux `link(2)` 回退、`dsh-util-ripgrep` 等）目前在 `runtime-builder/android/preload.mjs` 与 Android bundle 中以无 Fork 方式兼容，完整上游贡献清单维护在 [docs/upstream-prs.md](docs/upstream-prs.md)。

---

## 许可证与品牌图标声明

- 本仓库的原创源代码基于 [MIT License](LICENSE) 开源；上游 DeepSeek Harness 的源代码同样采用 MIT License。
- **版权图标排除声明（非 MIT）**：Android 应用图标（`android/app/src/main/res/mipmap-*/ic_launcher*` 与 `android/app/src/main/res/drawable/ic_launcher_*.xml`）引用自上游 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的官方图标（Copyright © 2026 DeepSeek AI），依据上游对兼容/复刻项目的引用许可使用，**不包含在本项目的 MIT 开源许可范围内**。详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
