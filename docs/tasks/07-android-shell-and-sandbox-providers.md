# 任务 07：本机轻量 Shell 与 Android 沙箱 Provider（S4）

- **开发顺序**：第 7 步（可与任务 08、09、10 并行）
- **前置依赖**：任务 06
- **复杂度**：**高**（需严格满足上游 `dsh-shell` 与 `dsh-sandbox` 的 fail-closed 契约、Landlock 探测与降级策略、子进程树清理、以及 `process.platform === 'android'` 上游 PR 整理）
- **推荐模型**：强推理 / 主力高配模型
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：D2、D3 与风险 S4）；参考上游 [`packages/shell/shell/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/shell/shell/README.md)、[`packages/shell/bash-local/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/shell/bash-local/README.md)、[`packages/sandbox/sandbox/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/sandbox/sandbox/README.md) 与 [`packages/sandbox/sandbox-local/README.md`](file:///C:/Users/33434/Documents/GitHub/deepseek-harness/packages/sandbox/sandbox-local/README.md)

---

## 1. 任务目标

让手机端本机 Agent 在默认轻量模式下（不装 Ubuntu 插件）就能**安全、稳定地执行 Bash 命令与文件搜索**：
1. 实现面向 Android `nativeLibraryDir` 静态工具链（`bash`/`rg`/`busybox`）的 `ctx.shell` 适配，确保 Agent 调用 `bash`、`grep`/搜索等工具稳定工作；
2. 实现遵循上游 `dsh-sandbox` 完整契约的 `@dsh-instant/dsh-sandbox-android`（替代在 `'android'` 上直接报错的上游 `dsh-sandbox-local`）；
3. 输出并验证需要提给上游 `deepseek-harness` 的 `android` 平台 PR 清单。

## 2. 核心设计要求

### 2.1 轻量静态工具链 PATH 封装与 `ctx.shell` 接入
1. **Busybox applet 符号链接映射**：
   - 在 App 私有目录建立受控 `bin/` 目录（如 `filesDir/runtime/shims/`），内含指向 `nativeLibraryDir/libdsh_bash.so`、`libdsh_rg.so` 与 `libdsh_busybox.so` 各常用命令（`ls`、`sed`、`awk`、`find`、`grep`、`tar`、`diff`、`patch`、`head`、`tail` 等）的符号链接（**符号链接指向 `nativeLibraryDir` 只读二进制，完全符合 Android W^X**；若某设备 SELinux 限制 symlink exec，则用 `libdsh_bash.so` 路径直调并通过 `BASH_ENV`/wrapper 函数映射）。
   - 将该目录置于受控 `PATH` 最前方（位于 `/system/bin` 之前），确保 `bash -c`、管道、重定向、`rg` 搜索全部开箱即用。
2. **与上游 `dsh-bash-sandbox` / `dsh-shell` 对接**：
   - 若上游 `dsh-bash-local` / `dsh-bash-sandbox` 可直接通过 `PATH` 找到 `bash`，优先直接复用上游包（零重复代码）；若上游硬编码了 `/bin/bash`，则在 `dsh-android-shell` 中实现标准 `ctx.shell` Service Provider 并把「可配置 shell 路径」记入 `docs/upstream-prs.md`。
   - 完整支持上游 `ctx.shell` 契约：前台 `result()`、后台 `onExpiry: 'none'`、超时终止整个进程组（`process.kill(-pid)`）不留孤儿进程、stdout/stderr 溢出落 spill 文件、标准退出标记 `[exit code: N]` / `[killed by signal: X]`。

### 2.2 Android 沙箱 Provider（`packages/dsh-sandbox-android/`）
严格实现上游 `@deepseek-ai/dsh-sandbox` 的 Service Definition（绝不悄悄放开无保护执行）：
1. **探测分级执行**：
   - **一级（内核支持 Landlock，Android 13+/Linux 5.13+ 部分内核）**：若任务 03 验证 `libdsh_landlock_run.so` 在该设备内核 probe 通过，优先使用 Landlock 强制执行 `read-only` 与 `workspace-write`（仅授权 workspace + 独立私有 temp 目录），并如实按内核 ABI 上报 `full` 或 `partial` 强制等级。
   - **二级（内核未开启 Landlock 或 SELinux 限制 `landlock_create_ruleset`）**：
     - 显式遵循 `dsh-sandbox` 契约——**禁止谎报 `full` 沙箱**！
     - 提供两种可配置策略（通过 `Config` 字段，非硬编码）：
       - 默认严格模式：`read-only` / `workspace-write` 无法在内核层强制时，按契约返回 `SANDBOX_UNAVAILABLE` 或通过 `ctx.approval` 触发上游已有的**人类审批升级流**（模型看到明确原因后可带 `justification` 申请 `danger-full-access`，由用户在手机界面点批准）；
       - 可选的「App-UID 边界 + 工具层审批」模式（显式标记 `enforcement: 'partial'`，提示用户此时仅受 Android 应用 UID 沙箱与 `fs-sandbox` 保护，子进程可读写本 App 私有目录，并仍受 `dsh-fs-sandbox` 与敏感路径屏蔽保护，特别要隔离 `dsh-home/` 凭据目录的环境变量和默认工作区外写操作）。
2. **敏感目录隔离**：
   - Agent 默认工作区必须位于独立目录（如 `filesDir/workspaces/<id>/`），**绝对禁止**默认 `cwd` 指向 `filesDir/dsh-home/`（防止 Agent 命令误读或覆盖 `.env`、凭据库、profile 配置）。
3. **注册进 `dsh-android-app` bundle**：通过 `cordis.patch.yml` 替换 `sandbox` 行指向 `@dsh-instant/dsh-sandbox-android`。

### 2.3 上游 PR 清单收口
将任务 03 与本任务确认的所有 `android` 平台兼容点整理到 `docs/upstream-prs.md`，每条包含：目标包、复现方式、最小改动方案、与当前 `Android-dsh-instant` 内的无 fork 绕过方式。

## 3. 禁止事项
- 不得谎报 `enforcement: 'full'` 当实际并未启用内核级隔离。
- 不得让 Agent 默认工作区落在 `dsh-home/` 或包含 API Key/`.env` 的目录。
- 不得留下僵尸子进程或忽略 `AbortSignal` 取消。

## 4. 产出物清单
- `packages/dsh-sandbox-android/`（`ctx.sandbox` Provider + 完整单测）
- `packages/dsh-android-shell/`（若上游需适配；含静态工具链 shim 初始化与 `ctx.shell` 集成测试）
- 更新 `packages/bundle-android-app/cordis.patch.yml`
- 更新 `docs/upstream-prs.md`

---

## 5. 验收步骤

### 5.1 自动化测试（退出码必须为 0）
```powershell
pnpm run typecheck
pnpm run test
```
单测必须覆盖：
1. Landlock probe 成功 / 失败两种分支的策略选择与 `enforcement` 字段准确性；
2. `read-only`、`workspace-write`、`danger-full-access` 三种模式的边界断言；
3. 超时与 `AbortSignal` 取消时，子进程及其孙进程全部被清理；
4. 工作区路径校验拒绝将 `dsh-home/` 设为工作区根路径。

### 5.2 真机端到端验收（物理 arm64 真机）
在真机本机模式下开启新会话（指向测试工作区），依次验证：
1. **常用 Agent Bash 命令全通**：通过模型（或直接调用工具测试）执行包含以下特性的命令，均返回正确结果与退出码 0：
   - Bash 数组/条件语法（`[[ -n "ok" ]] && arr=(a b c); echo "${arr[1]}"`）——验证是真 GNU `bash`，不是 `mksh`；
   - `rg` 全文正则搜索工作区文件；
   - `find` + `sed` + `awk` + `tar` 管道组合；
   - 大输出命令（> 100 KB）触发 spill 文件而不撑爆内存。
2. **后台任务与中止**：启动 `sleep 60` 并立刻在 Web UI 点击停止/取消，用 `adb shell ps -ef` 确认 `sleep` 与 `bash` 进程均在 3 秒内彻底消失。
3. **沙箱拦截与审批升级流**：
   - 在真机确认当前内核的 Landlock probe 真实结果并记录；
   - 尝试向工作区外写文件（如 `touch /data/local/tmp/x` 或写向 `dsh-home/`）：
     - 若设备支持 Landlock：验证写入被内核直接拒绝，返回 `[sandbox: file access denied under workspace-write mode]`，且模型可按流程发起审批升级、手机界面弹出原生上游审批框；
     - 若设备不支持 Landlock：验证严格模式下不静默放行，明确触发 `SANDBOX_UNAVAILABLE` 或审批确认流程，拒绝后不执行任何命令。
4. **环境变量隔离检查**：在 Agent Bash 中执行 `env`，确认输出**不包含**任何本机认证凭据（`dsh-android-session`）和未显式授权的宿主敏感变量。

### 5.3 通过判定标准
- [ ] 5.1～5.2 全部通过，附真机命令输出截图与 Landlock 探测记录。
- [ ] `docs/upstream-prs.md` 已完整更新。
- [ ] 不存在任何"静默无沙箱放行"路径。
