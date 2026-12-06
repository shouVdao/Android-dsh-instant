# 任务 01：仓库骨架、目录约定与跨端协议契约

- **开发顺序**：第 1 步（所有任务的公共前置）
- **前置依赖**：无
- **复杂度**：**低**（脚手架与 Schema 定义，结构明确、无系统级不确定性）
- **推荐模型**：轻量快模型 / 中等主力模型
- **总架构约束**：必读 [`docs/architecture-direction.md`](../architecture-direction.md) 与 [`docs/tasks/README.md`](./README.md)

---

## 1. 任务目标

搭建 `Android-dsh-instant` 的 monorepo 仓库骨架，固定 Android 端与 Node/TS 插件端的目录结构、构建工具链版本、共享协议契约（IPC / 认证握手 / 主机注册表）以及符合安全规范的 CI 基础流水线，使后续并行任务（02 与 03）能在互不冲突的目录中直接开工。

## 2. 范围边界

### 需要完成
1. **目录结构初始化**：
   ```text
   android/                  # Kotlin Android 工程（Gradle Kotlin DSL, minSdk=29, targetSdk=35）
     app/                    # 应用模块（预留 shell/, runtime/, bridge/, hosts/, security/ 包）
     build.gradle.kts
     settings.gradle.kts
   packages/                 # Node/TS Cordis 插件与 bundle（pnpm workspace, ESM, strict TS）
     android-protocol/       # 共享类型与 JSON Schema（Shell <-> Host 私有 IPC、主机清单、运行时状态）
   runtime-builder/          # Node 24 NDK 构建脚本、静态工具构建脚本、dsh 运行时打包脚本占位
   tooling/                  # APK 构建、版本号生成、SHA 校验与真机辅助脚本占位
   docs/
     upstream-prs.md         # 记录需提给上游 deepseek-harness 的 PR 清单模板
   .github/workflows/ci.yml  # 基础 CI：Kotlin lint/unit test、TS typecheck/test、Schema 校验
   ```
2. **协议契约（`packages/android-protocol/` 与 `android/` 共享 Schema）**：
   - **Host 启动与认证 IPC 契约**：定义 `starting` → `auth-credential`（一次性随机凭据）→ `ready(host, port, profile)` → `fatal(code, message)` → `shutdown` → `shutdown-complete` 的消息帧格式（JSON-lines over Unix Domain Socket 或专用匿名管道，严禁走环境变量/命令行参数/明文文件传递凭据）。
   - **能力桥 IPC 契约（`ctx.android` 预留）**：请求/响应/事件帧基础信封（`id`、`method`、`params`、`result`、`error{code,message}`、`cancel`），强制要求单调递增或 UUID 请求 ID、超时语义与取消帧。
   - **主机清单 Schema（`hosts.schema.json`）**：支持 `local`、`direct`、`ssh-tunnel` 与未来自定义 `transportType`，字段包含 `id`、`name`、`kind`、`origin`（或传输配置）、`loopbackIp`（仅隧道类，`127.0.1.x`）、`lastUsedAt`，**禁止在主机清单中持久化明文 token 或 cookie**。
   - **构建与包管理约束**：
     - 根 `package.json` 固定 `"type": "module"`、`packageManager: "pnpm@11.28.5"`、`engines.node: "^24.22.3 || >=26.13.1"`（与上游 `deepseek-harness` 保持一致）。
     - TypeScript 启用 `strict: true`、`noImplicitAny: true`、ESM `NodeNext`。
     - Android Gradle 固定 `minSdk = 29`、`targetSdk = 35`、`compileSdk = 35`、`useLegacyPackaging = true`（确保 `jniLibs/lib*.so` 解压至 `nativeLibraryDir` 可执行），并预置 `arm64-v8a`（主力）与 `x86_64`（模拟器测试）product flavors。
3. **CI 安全基线**（吸取 dsh go 审计 A-10）：
   - `.github/workflows/ci.yml` 中**所有**第三方 GitHub Action 必须钉死为 **40 位完整 commit SHA**（禁止 `@v4`、`@main` 等可变标签）。
   - 顶层显式声明最小权限 `permissions: { contents: read }` 与每个 job 的 `timeout-minutes`。

### 禁止事项
- 不得在本任务编写业务功能代码（WebView 加载逻辑、Node 交叉编译、插件实现均属于后续任务）。
- 不得 fork 或拷贝 `deepseek-harness` 源码到本仓库。
- 不得把 `targetSdk` 降回 28。

## 3. 产出物清单

- 根目录 `package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`.gitignore`
- `packages/android-protocol/`（TypeScript 类型 + JSON Schema + 单元测试）
- `android/` 可编译空工程（含 `gradlew`、ABI flavor 配置、`useLegacyPackaging = true`、空单测通过）
- `docs/upstream-prs.md` 模板
- `.github/workflows/ci.yml`

---

## 4. 验收步骤

### 4.1 前置检查
1. 确认 `git status` 仅包含本任务规划的文件，无误拷贝的上游源码或大体积二进制文件。
2. 核对 `android/app/build.gradle.kts`：确认 `minSdk >= 29`、`targetSdk >= 35`、`packaging.jniLibs.useLegacyPackaging = true`。

### 4.2 自动化命令验收（必须全部退出码为 0）
1. Node/TS 工作区校验：
   ```powershell
   pnpm install
   pnpm run typecheck
   pnpm run test
   ```
   - 预期：`packages/android-protocol` 的 Schema 校验测试覆盖合法样例与非法样例（缺失必填字段、非法 `loopbackIp` 如 `127.0.0.1` 冲突或非 `127.0.1.0/24`、包含禁止字段 `token`/`cookie`）。
2. Android 工程校验：
   ```powershell
   cd android
   .\gradlew.bat :app:testArm64DebugUnitTest :app:assembleArm64Debug
   ```
   - 预期：成功产出 `arm64Debug` APK，且单测全部通过。
3. ABI 产物纯净性检查：
   - 解压产出的 `arm64Debug` APK，确认 `lib/` 下不含 `x86_64`、`armeabi-v7a` 等其他架构目录（若当前尚无 `.so`，确认 `abiFilters` 配置仅包含 `arm64-v8a`）。

### 4.3 安全与反向用例验收
1. **CI SHA 钉死检查**：扫描 `.github/workflows/*.yml` 中所有 `uses:` 行，确认 100% 匹配 `@[0-9a-f]{40}`；存在任意可变 tag（如 `@v4`、`@main`）即判**不通过**。
2. **CI 权限与超时检查**：确认每个 workflow 声明了 `permissions:` 且每个 job 声明了 `timeout-minutes:`。
3. **协议防泄密反向测试**：单元测试中向主机清单 Schema 传入含 `cookie` / `token` / `apiKey` 的对象，确认校验**显式拒绝**（`additionalProperties: false`）。
4. **IPC 非法帧反向测试**：单元测试中传入畸形 JSON、超大帧、未知 `method` 或缺失 `id` 的 IPC 消息，确认解析器返回结构化错误码而不抛未捕获异常。

### 4.4 通过判定标准
- [x] 4.1～4.3 全部通过且保留完整命令输出日志（见 `docs/acceptance/`，提交 `9067e72`）。
- [x] 无任何跳过/屏蔽测试（`skip`/`@Ignore`）：Vitest 108 passed / 0 skipped，Kotlin 5 passed / 0 skipped。
- [x] 任务 02 与任务 03 可基于当前提交零冲突并行开始（`android/app/src/main/java/dev/dshinstant/app/{shell,runtime}` 与 `packages/` 互不相交）。
