# 任务 06：`android` Profile、`dsh-android-app` Bundle 组装与 Plugin Manager 端到端闭环（核心里程碑）

- **开发顺序**：第 6 步（**核心里程碑**：正式兑现 Android 上 `everything-is-a-plugin`）
- **前置依赖**：任务 05
- **复杂度**：**高**（Cordis 多层 Profile/Bundle 组合、运行时模块解析、HMR 联动、W^X 下 launcher 注入 `pnpm`、真机动态安装并热重载前后端双面插件）
- **推荐模型**：强推理 / 主力高配模型
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：不变量 1/2/3、D3、D6）；参考上游 [`packages/boot/app-boot/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/boot/app-boot/README.md)、[`packages/boot/plugin-manager/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/boot/plugin-manager/README.md)、[`docs/subsystems/client-modules.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/docs/subsystems/client-modules.md)

---

## 1. 任务目标

以**零 fork、纯组合**的方式定义手机端 `android` profile 与 `dsh-android-app` bundle，并打通手机端 **Plugin Manager 完整生命周期**，在物理真机上端到端验证：
> **用户可在手机 Web UI 里一键安装一个包含前端（`dsh.client` 修改 slot/新增页面）与后端（新增 Cordis 服务/工具）的第三方纯 JS 插件，免重启热重载生效、可复用后端能力，并可正常停用与卸载。**

## 2. 核心设计要求

### 2.1 `dsh-android-app` Bundle（`packages/bundle-android-app/`）
1. 严格遵循上游 bundle 声明规范（`package.json` 中的 `dsh.bundle.patch` 指向 `cordis.patch.yml`），**叠加**在 `["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@dsh-instant/dsh-android-app"]` 之上。
2. `cordis.patch.yml` 职责：
   - 挂载 `@dsh-instant/dsh-android-auth`（任务 05）；
   - 配置 `webserver` 绑定 `127.0.0.1` + `port: 0`，关闭自动打开系统浏览器（`openBrowser: false`、`printUrl: false`）；
   - **中端机资源裁剪（D6）**：
     - 禁用手机不需要的桌面重型行（如 `office-kit`、桌面原生目录选择器等，保留页内浏览选择器 `ui-directory-picker-browse`）；
     - 将 `session-query-sqlite` 覆盖为 `openAt: 'first-search'`（延迟到首次搜索再打开 SQLite 索引）；
     - 保持 `dsh-hmr` 为 config-only 模式（`root: []`），避免在手机上扫描监控大目录；
   - 预留后续任务 07（Android shell/sandbox）、任务 08（`ctx.android`）、任务 09（`remote-hosts`）、任务 10（`dsh-android-ui`）的插槽位。
3. **Profile 初始化与恢复**：
   - 首次启动在 `$DSH_HOME/profiles/android/` 初始化 profile（`package.json`、`cordis.patch.yml`、`pnpm-workspace.yaml`），不覆盖已有用户配置；
   - 接入上游 `app-boot` 提供的 `sanitizeProfile()` 作为 Kotlin 加载页「安全模式恢复」按钮的后端动作：当用户装了坏插件导致启动失败时，一键备份 `cordis.patch.yml` 并回退到默认 bundle 列表，保证用户永远能恢复。

### 2.2 打通手机端 Plugin Manager（S2 核心）
1. **Launcher 注入内置 `pnpm`**：
   - 对齐上游 Desktop 与 `dsh-plugin-manager` 契约，在启动器 launcher facts 中传入内置 `pnpm.mjs` 的执行器（经 `nativeLibraryDir/libdsh_node.so` 调用，不要求系统 `PATH` 上有 `pnpm`）；
   - 强制为包管理子进程注入 `pnpm_config_package_import_method=copy` 与 `npm_config_package_import_method=copy`（避开 Android 硬链接限制），并将 pnpm store 与 cache 固定到 `filesDir/pnpm-store/`（位于 App 私有存储内，避免写入只读路径）。
2. **国内网络与镜像兜底**：确认上游 `fallbackRegistries`（含 `npmmirror`）与离线本地包安装（`file:` / `.tgz`）在真机均可用。
3. **原生 `.node` 插件失败可诊断**：若用户尝试安装带有原生编译脚本或 `.node` 的插件，验证上游 `pendingBuilds` 阻止机制生效，给出清晰错误提示，不破坏既有 profile（manifest 与 lockfile 正确回滚）。

### 2.3 编写双面端到端验证插件（`examples/plugin-e2e-canary/`）
专门编写一个标准第三方纯 JS 测试插件（遵守上游 `dsh.bundle` + `dsh.client` 规范，**零上游特权**）：
- **后端半**：
  - 复用现有上游后端服务（例如注入 `ctx.sessions` 读取当前会话数，并注册一个自定义模型工具 `canary_echo` 到 `ctx.tools` 或一个 slash 命令到 `ctx.commands`）；
  - 暴露一个自定义 Remote/HTTP 路由供前端调用。
- **前端半（`exports["./client"]`）**：
  - 在上游官方 slot 中新增一个侧边栏全局面板（`sidebar.panellist` + `main`），并在聊天页某个 slot（如输入区或会话头）挂载一个可见交互组件；
  - 点击前端按钮能调用本插件后端新增的能力并实时回显结果。

## 3. 禁止事项
- 不得把 `plugin-e2e-canary` 预先静态编进 APK——它必须通过手机上的 **Plugin Manager 动态安装**！
- 不得修改上游 `dsh-plugin-manager`、`dsh-client-modules` 或 `dsh-base` 源码。
- 不得为了装插件放开 `allowBuilds` 自动执行未知第三方 postinstall 脚本。

## 4. 产出物清单
- `packages/bundle-android-app/`（`package.json`、`cordis.patch.yml`、Android profile launcher 入口与单测）
- `examples/plugin-e2e-canary/`（含前后端双面的标准第三方插件及其打包脚本，可产出 `.tgz` 供真机离线/在线安装测试）
- Kotlin 加载页接入「安全模式恢复（`sanitizeProfile`）」交互

---

## 5. 验收步骤

### 5.1 自动化构建与组合校验（退出码必须为 0）
```powershell
pnpm run typecheck
pnpm run test
pnpm --filter @dsh-instant/plugin-e2e-canary run build
pnpm --filter @dsh-instant/plugin-e2e-canary pack
```
1. 桌面侧组合检查：用 `dsh --profile android --dump-config` 验证组合树无冲突行、无双注册服务、`office-kit` 已禁用、`session-query-sqlite.openAt === 'first-search'`。
2. 构建包含新运行时资产的 `arm64Debug` APK 并安装到真机。

### 5.2 真机端到端「Everything-is-a-Plugin」黄金验收（物理 arm64 真机，**核心一票否决项**）
在真机打开 App 进入本机 `dsh web`：
1. **初始启动检查**：
   - 验证启动日志无 `office-kit` 加载、未在启动时打开 `session-query-sqlite`（直到在界面执行一次会话搜索才首次打开）；
   - 打开 **Plugins** 页面，确认官方内置插件列表与状态正常显示。
2. **动态安装第三方双面插件**：
   - 通过手机 Web UI 的 **Plugins** 页面安装 `plugin-e2e-canary`（可走本地 `.tgz` 路径或测试 registry，至少验证一次真实网络 registry 安装一个纯 JS 社区/测试包）；
   - 观察安装日志流实时输出，安装成功并触发 HMR（**不重启 App、不重启 Node 进程**）。
3. **验证前端自由修改 + 后端复用与新增**：
   - 无需重启，左侧抽屉出现 `plugin-e2e-canary` 新增的全局面板入口；聊天页指定 slot 出现其挂载组件；
   - 点击插件前端按钮，成功调通插件后端路由并显示其从上游 `ctx.sessions` 读到的真实会话统计；
   - 在聊天中触发 `canary_echo` 工具/命令，确认后端新增能力正常工作。
4. **热停用与彻底卸载**：
   - 在 Plugins 页面关闭该插件 → 确认前端面板、slot 组件与后端工具立刻消失（`ctx.effect` 完整回滚），不留报错；
   - 点击移除（Remove）→ 确认插件从 `profiles/android/package.json` 与 `node_modules` 清除；重启 App 后确认一切干净。

### 5.3 反向与故障恢复验收
1. **坏插件 / 坏 patch 安全模式恢复**：
   - 人工向真机 `$DSH_HOME/profiles/android/cordis.patch.yml` 写入非法 YAML 或指向不存在的必需插件，重启 App；
   - 确认本地加载页展示清晰的启动诊断信息（非白屏、非闪退），并提供「安全模式恢复」按钮；
   - 点击恢复按钮 → 确认调用 `sanitizeProfile` 生成 `.bak-<timestamp>` 备份并成功重新启动进入主界面，既有会话日志完好无损。
2. **安装非 bundle 包回滚测试**：通过 Plugin Manager 尝试安装一个普通 npm 包（无 `dsh.bundle` 声明，如 `is-odd`），确认 Plugin Manager 报 `not-bundle` 并自动恢复 `package.json` 与 `pnpm-lock.yaml`，不污染 profile。
3. **带 build script 的包拦截测试**：尝试安装一个含 `postinstall` 脚本的测试包，确认被 pnpm 11 `pendingBuilds` 拦截，不经用户明确批准绝不自动执行脚本。

### 5.4 通过判定标准
- [ ] 5.1～5.3 全部通过；5.2 附真机安装前/安装后/卸载后截图与 Node 进程 PID 未变证明（证实真 HMR）。
- [ ] 全过程零 fork 上游、零修改上游源码。
