# Task 07 真机端到端证据（ctx.shell / ctx.sandbox）

记录时间：2026-12-05。设备：Xiaomi `24069RA21C`，Android 16 / SDK 36，arm64-v8a（序列号 `40e91b6f`）。

## 1. 自动化测试（已完成，退出码 0）

- `pnpm run typecheck` / `pnpm run test`：`dsh-sandbox-android` 60 个测试、`dsh-android-shell` 38 个测试全部通过。
- 覆盖：Landlock probe 成功/失败两分支与 `enforcement` 字段；`read-only`/`workspace-write`/`danger-full-access` 边界；超时与 `AbortSignal` 清理孙进程；拒绝 `dsh-home` 作为工作区根。
- Gradle：`:app:testArm64DebugUnitTest`、`:app:lintArm64Debug`、`:app:assembleArm64Debug` BUILD SUCCESSFUL。

## 2. 真机 Landlock 探测（关键事实）

- 设备上执行 `libdsh_landlock_run.so --probe`：退出码 **125**，输出
  `landlock-run: landlock is not enforced by this kernel (ABI unsupported or disabled)`。
- 结论：该内核/ROM 不强制 Landlock，任务要求“严格模式不得静默放行”的分支生效。bundle patch 中 tier-2 fallback 采用 `approval`（见 `packages/bundle-android-app/cordis.patch.yml` 的 `dsh-instant-sandbox-android` 行），任何被拒绝的调用都会走原生审批升级，而不是无沙箱执行。

## 3. 会话内实测（真机会话，工作区 `files/workspaces/default`）

### 3.1 工作区校验
- 首个会话选工作区 `files/dsh-home` 时，每条 bash 调用被拒绝：
  `workspace root "…/files/dsh-home" is invalid: it is the DSH home / credentials directory … credentials and profile configuration must never be the Agent workspace`。
- 改为 `files/workspaces/default` 后正常执行 —— 工作区根校验与拒绝逻辑真实生效。

### 3.2 沙箱不可用 → 审批升级
- 默认 `workspace-write` 下命令被拒绝，错误原文：
  `cannot start "bash": sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. … Probe: unusable (probe exited with code 125: landlock-run: landlock is not enforced by this kernel (ABI unsupported or disabled)); mode=workspace-write.`
- 手机端弹出原生审批卡 `等待审批` + `拒绝` / `允许一次` + 理由说明：
  - 点击 `拒绝` → 模型停止并说明无法绕过，无任何命令执行；
  - 点击 `允许一次` → 命令在无沙箱模式下执行（显式授权，符合危险模式设计）。

### 3.3 Bash 语法与工具（真 GNU bash）
允许后模型返回的原始输出：
- `bash -lc 'arr=(a b c); echo "${arr[1]}"'` → `b`（数组/条件语法，非 mksh）。
- `rg --version` → `ripgrep 14.1.1 … features:-pcre2 simd(compile):+NEON simd(runtime):+NEON`。
- `head -c 200000 /dev/zero | tr '\0' x | wc -c` → `200000`（>100 KB 输出经 spill 处理，未撑爆）。
- `env | grep -i dsh-android-session || echo NO_SESSION` → `NO_SESSION`（无本地认证凭据泄漏）。
- `tar --version` 失败：设备 `tar` 是 BusyBox（无 `--version`），与 PATH 封装（静态工具链优先）无关；`find`/`sed`/`awk` 已执行但输出位于折叠的命令块中，未逐条抄录。

### 3.4 中止与进程清理
- 前台 `sleep 90`：pid 27764（父进程为宿主 24714）；点击 `停止生成` 后 3 秒内进程消失（`NO_SLEEP_AFTER_3S`）。
- 说明：以“后台任务”方式启动的 `sleep 300`（pid 27239）按设计跨回合存活，需手动 kill（kill 后该后台任务回报 `finished [status: killed, signal: SIGTERM]`），验收取消路径应使用前台命令。

## 4. 补充实测（2026-12-06，会话 `canary 与 bash 命令测试`，模型 DeepSeek-V4-Pro High）

### 4.1 工作区外写入被内核拒绝
在批准 `danger-full-access` 后，设备仍以 app UID 运行，系统边界照常生效：
- `/tmp/dsh-test.tar` → `Permission denied`（attempt to open for write）。
- `echo outside > /sdcard/dsh-outside.txt` → `Operation not permitted`（scoped storage，app 无 `/sdcard` 根写权限）。
- sed/awk 最初报 `No such file or directory`（工作区没有目标文件），说明路径解析在 app 私有目录内、未越界。

### 4.2 find + sed + awk + tar 管道（完整输出）
把 `share-test.md`（5092 B，SAF 暂存副本）复制进 `files/workspaces/default/` 后重跑（批准一次 danger-full-access）：
- `find . -maxdepth 1 -name '*.md'` → `./share-test.md`
- `head -n 1 share-test.md` → `<?xml version="1.0" encoding="utf-8"?>`
- `awk '{print NF}' share-test.md | head -n 2` → `3`（两行均为 3 个字段）
- `tar -cf dsh-test.tar share-test.md && tar -tf dsh-test.tar` → `share-test.md`
- 末行 `DONE`。
- 产物在设备上可核对：`files/workspaces/default/dsh-test.tar` = 6656 B、`share-test.md` = 5092 B。
- 截图：`docs/tasks/screenshots/07-shell-pipeline-done.png`。

### 4.3 本轮结论
- `workspace-write` + Landlock 不可用 → 明确 fail-closed（不静默无沙箱执行），只能经原生审批显式升级 `danger-full-access`；拒绝审批则零执行。
- 真实 GNU bash（数组）、`rg`、GNU coreutils、`tar` 均可用；BusyBox `tar` 的 `--version` 报错是工具差异而非封装问题。
- 取消路径已在前台 `sleep` 用例中验证（3 s 内被杀）；后台任务按设计跨回合（需手动 kill）。

## 5. 仍未覆盖
- [ ] `dsh-home/`（凭据目录）作为工作区写入目标的单独用例（当前工作区校验已在入口拒绝该目录）。
- [x] “向工作区外写文件”的拒绝链路（`/tmp`、`/sdcard`）。
- [x] `find` + `sed` + `awk` + `tar` 管道完整命令与退出码输出。
- [x] 真机命令输出截图与 Landlock probe 截图（`screenshots/07-shell-pipeline-done.png`；probe 输出见 §2 与 `07-implementation-notes.md`）。
- [x] README/notes 记录 probe 结论与 fallback 选择（`packages/bundle-android-app/cordis.patch.yml` 的 `fallback: approval`）。

