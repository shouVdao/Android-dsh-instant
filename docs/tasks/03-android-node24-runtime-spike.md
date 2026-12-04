# 任务 03：轨道 A — Android Node 24 原生编译、静态工具链与 Headless 真机验证（S1/S2/S3）

- **开发顺序**：第 3 步（**轨道 A**，本项目最高风险项，可与任务 02 在第 1 天并行执行）
- **前置依赖**：任务 01
- **复杂度**：**极高**（NDK 交叉编译 Node 24/V8、Termux 补丁迁移、Android Bionic 动态链接与 W^X、`process.platform === 'android'` 依赖树排雷、原生 `.node` 模块边界验证）
- **推荐模型**：**顶级强推理模型**
- **总架构约束**：[`docs/architecture-direction.md`](../architecture-direction.md)（重点：D2、D3 与风险 S1/S2/S3）

---

## 1. 任务目标

攻克整个移植项目最大的技术不确定性：
1. 建立**可复现**的构建流水线，产出可在 Android arm64 真机（targetSdk ≥ 35、免 Root、免 PRoot）`nativeLibraryDir` 下直接执行的 **Node 24.x**（满足上游 `^24.22.3 || >=26.13.1`）及静态工具链（`bash`、`rg`、`busybox`）；
2. 摸清并解决所有原生依赖与 `process.platform === 'android'` 兼容性问题；
3. 在物理 Android 真机上从 `nativeLibraryDir` 跑通上游原版 `@deepseek-ai/dsh --profile headless`，并验证 `child_process` 子进程与内置 `pnpm` 运行。

## 2. 核心设计要求

### 2.1 Node 24 arm64 NDK 构建（可复现脚本）
1. **参考已验证配方**：基于 Termux `termux-packages/packages/nodejs` 对应 Node 24.x 的 Android/NDK 补丁集，构建**不依赖 `/data/data/com.termux` 绝对路径**的独立二进制（使用 `$ORIGIN` RPATH 或静态链接 ICU/OpenSSL/zlib/c-ares/libuv/nghttp2/simdutf/sqlite 等依赖，尽量收敛为单文件 `libnode.so` + 极少必要共享库）。
2. **必须保留的 Node 24 内置特性**（核对上游硬需求）：
   - 内置 `node:sqlite`（供上游 `dsh-session-query-sqlite` 使用，**严禁** `--without-sqlite`）；
   - 内置 Zstd（`node:zlib` zstd，供上游 `dsh-session-persistence-jsonl` 默认压缩使用）；
   - ESM / CommonJS 加载器、`--expose-internals` 支持（对齐上游 Desktop 启动参数）；
   - 系统证书与 DNS 解析正常（验证 Android 上 `fetch('https://api.deepseek.com')` 与 `dns.lookup` 工作，注意 Android 没有 `/etc/resolv.conf` 时 c-ares / `getaddrinfo` 的行为，参考 `dsh go/runtime/direct/dns.mjs` 的排雷经验，确认 Bionic `getaddrinfo` 原生可用）。
3. **产物体积与锁版本**：在 `runtime-builder/node/lock.json` 中钉死 Node 源码版本号、tarball SHA256、NDK 版本、补丁文件与编译参数。

### 2.2 静态轻量 Shell 工具链（`jniLibs`）
为解决上游 `dsh-bash-local` 依赖 `bash` 而 Android 仅有 `mksh`+`toybox` 的问题，产出以下 arm64 静态可执行文件并改名为 `lib*.so`（符合 Android W^X）：
- `libdsh_bash.so`（静态编译 GNU bash）
- `libdsh_rg.so`（静态编译 ripgrep）
- `libdsh_busybox.so`（静态编译精简 busybox，含 `ls`/`cat`/`sed`/`awk`/`grep`/`find`/`tar`/`gzip`/`wc`/`head`/`tail`/`cut`/`sort`/`uniq`/`tr`/`xargs`/`mkdir`/`rm`/`cp`/`mv`/`chmod`/`env`/`which`/`diff`/`patch` 等）
- 控制总体积在合理范围（目标 ≤ 10 MB），所有脚本与源码版本钉死在 `runtime-builder/tools/lock.json`。

### 2.3 原生 `.node` 模块盘点与 `process.platform === 'android'` 全量扫描（S1/S3）
对上游 `deepseek-harness` 完整生产依赖树做一次彻底的静态 + 运行时审计，写入 `docs/spikes/s1-s3-runtime-audit.md`：
1. **原生模块盘点**：
   - `node-addon-require-builtin`：验证传入 `--expose-internals` 是否能完全绕过它，或是否需要为 `android-arm64` 编译其 `.node` 并放进 `nativeLibraryDir`。
   - `@deepseek-ai/node-addon-system`（`flock` 与 `landlock-run`）：检查其在 `android-arm64` 上能否用 NDK 编译为 `libdsh_system_addon.so` / `libdsh_landlock_run.so`，以及在真机内核上 `flock` 与 Landlock 的真实表现。
   - 其他任何含 `.node`、`.gyp`、`prebuilds/`、`optionalDependencies` 的包（如 `node-pty` 等）：逐一列出，标明"可禁用 / 需编译 / 移入可选插件"。
   - **第三方插件 `.node` 加载边界测试**：在 targetSdk 35 真机上，测试从 `filesDir`（可写应用私有目录）`process.dlopen()` 加载一个测试 `.node` 文件是成功还是被 SELinux `app_data_file` 拦截，记录确定结论。
2. **`process.platform === 'android'` 扫描**：
   - 扫描上游所有检查 `process.platform` 或 `dsh.bundle.platforms` 的位置，列出哪些在 `'android'` 下会失败或被跳过；
   - 将确需上游修复的条目按「包名、位置、现象、最小改法」登记到 `docs/upstream-prs.md`。

### 2.4 W^X 合规验证（S2 前置）
1. 将编译出的 `libdsh_node.so`（及上述静态工具）打包进最小验证 APK 的 `jniLibs/arm64-v8a/`（`targetSdk = 35`）。
2. 在真机上通过 App 自身权限（**禁止**用 `adb shell` 冒充 App SELinux 域）执行：
   - 从 `nativeLibraryDir` 启动 `libdsh_node.so`；
   - 在 Node 内通过 `child_process.spawn` 调用 `libdsh_node.so` 与 `libdsh_bash.so`；
   - 在 Node 内调用内置 `pnpm`（`pnpm.mjs`），设 `pnpm_config_package_import_method=copy`，向 App 私有目录安装一个纯 JS npm 包。

## 3. 禁止事项
- 不得使用 `adb shell /data/local/tmp/...` 的结果冒充 App `untrusted_app` SELinux 上下文下的真机通过。
- 不得把 `targetSdk` 降到 28 来绕过 W^X。
- 不得直接抄 Termux 硬编码 `/data/data/com.termux` 路径的二进制作为最终构建产物。
- 不得修改上游 `deepseek-harness` 仓库代码。

## 4. 产出物清单
- `runtime-builder/node/`（可复现构建脚本、`lock.json`、补丁目录、构建文档）
- `runtime-builder/tools/`（静态 `bash`/`rg`/`busybox` 构建脚本与 `lock.json`）
- `docs/spikes/s1-s3-runtime-audit.md`（原生模块盘点、`dlopen` 实测、`process.platform === 'android'` 扫描报告、产物大小与冷启动基线）
- `docs/upstream-prs.md`（更新需提上游的 PR 条目）
- 最小真机自检入口（仅在 Debug 构建中可用的 Spike 验证触发器，用于执行下方真机验收）

---

## 5. 验收步骤

### 5.1 可复现构建验收
1. 在干净 Linux 构建机 / Docker 容器中执行 `runtime-builder/node/build.sh` 与 `runtime-builder/tools/build.sh`，退出码为 0。
2. 对所有产出 ELF 二进制执行检查（`readelf -d` / `file`）：
   - 架构为 `AArch64`（arm64）；
   - `NEEDED` 仅包含 Android NDK 标准系统库（如 `libc.so`、`libm.so`、`libdl.so`、`liblog.so`、`libz.so` 等）或随包打入 `jniLibs` 的库，**严禁**出现 `libtermux*` 或 `/data/data/com.termux` 的 `RUNPATH`/`RPATH`；
   - 静态工具（`libdsh_bash.so`、`libdsh_rg.so`、`libdsh_busybox.so`）无外部非常规动态依赖，总大小记录在报告中。

### 5.2 真机 App 进程内验收（必须在 `targetSdk >= 35` 的物理 arm64 真机上、在 App 进程自身 SELinux 域内完成）
在真机上安装 Debug APK 并触发内置 Spike 自检，全部通过并收集真实 stdout/stderr 日志：
1. **Node 版本与内置模块检查**：
   - `process.versions.node` 满足 `^24.22.3 || >=26.13.1`；
   - `import('node:sqlite')` 创建内存与磁盘 FTS5 表、插入并检索成功；
   - `import('node:zlib')` 执行 `zstdCompressSync` / `zstdDecompressSync` 往返字节一致；
   - 传入 `--expose-internals` 后验证 Cordis Loader 所需内部接口可访问；
   - 对公网 HTTPS 端点（如 `https://api.deepseek.com` 或 `https://registry.npmmirror.com`）发起 `fetch()`，DNS 解析与 TLS 证书校验均成功。
2. **W^X 与子进程检查**：
   - Node 内 `child_process.spawnSync(nativeLibDir + '/libdsh_bash.so', ['-c', 'echo ok && which rg'])` 返回退出码 0 且输出正确；
   - Node 内通过 `libdsh_node.so` 启动子进程执行 `pnpm.mjs add <轻量纯JS包>`（设 `pnpm_config_package_import_method=copy`），成功写入 App 私有目录下的 `node_modules` 并可被 `import()` 加载。
3. **上游 `dsh --profile headless` 真实跑通**：
   - 将上游构建好的 `dsh` 运行时产物放入测试目录，在真机 App 进程内启动 `dsh --profile headless --dump-config` 退出码为 0；
   - 至少用 mock LLM（或配置测试 Key）跑通 1 轮 headless 会话，验证 JSONL 日志落盘（含 zstd 压缩帧）与进程干净退出。

### 5.3 反向与边界验收
1. **W^X 负面确认**：验证直接在 `filesDir` 中执行某拷贝出的可执行文件会被 Android 10+ 拒绝（确认真机测试环境确实处于 `targetSdk >= 35` 的 W^X 强制状态，而非宽容测试机）。
2. **`filesDir` 下 `.node` 的 `dlopen` 实测**：将测试 `.node` 放入 `filesDir` 尝试加载，无论成功或失败均记录真实报错码与 Android 版本/内核版本到 `s1-s3-runtime-audit.md`，作为后续插件系统是否允许原生模块的权威依据。
3. **无网络/断网失败行为**：关闭手机网络后执行 `pnpm add`，确认在超时内明确失败并返回错误码，不挂死进程。

### 5.4 通过判定标准
- [ ] 5.1～5.3 全部完成，真机日志与 `readelf` 证据写入 `docs/spikes/s1-s3-runtime-audit.md`。
- [ ] `docs/upstream-prs.md` 已列出所有 `process.platform === 'android'` 阻碍项（若为 0 项需附扫描命令与证明）。
- [ ] 若 S1 出现不可克服的阻塞（如特定内核/NDK 无法编译 Node 24），**立即停止并上报触发文档第 7 节兜底方案评审**，不得擅自降级到 Node 18 或 fork 上游。
