# 任务 06 实现笔记（Android profile + Plugin Manager E2E）

状态图例：`[x]` 已实现并本地验证 · `[~]` 已实现但仅静态/桌面验证 · `[ ]` 未做（见 LEAD TODO）

## 交付清单

- [x] A. `packages/bundle-android-app/`：`package.json` + `cordis.patch.yml`（Android 行、webserver/loopback、office-kit 关闭、目录选择器、sqlite openAt、hmr、sandbox 行、task 07/08 行、09/10 注释槽位）。桌面 dump-config 已核对（见 F）。
- [~] B. `android/.../runtime/AndroidProfile.kt` + JVM 单测已写；`DshProcess`/`DshHostService`/`MainActivity` 的接线按约定**未改**，精确 diff 见 LEAD TODO。Kotlin 编译与单测未在本机运行（无 Gradle 权限、无 kotlinc）。
- [~] C. `runtime-builder/android/host-bootstrap.mjs`：默认 `--profile android`、bundled pnpm `packageManager`、store/cache、copy 导入方式、agent workspace chdir。Node 语法与桌面行为已验证；真实设备上 pnpm 子进程未验证。
- [x] D. `runtime-builder/pack-dsh.mjs`：把 7 个 `@dsh-instant/*` 打进 runtime 的 hoisted `node_modules` 并可离线解析；canary 明确排除。归档已构建 + 校验。
- [x] E. `examples/plugin-e2e-canary/`：host half（`canary_echo` + `/canary/stats`）+ `./client` half（侧栏面板 + 聊天输入区按钮）+ 自己的 `cordis.patch.yml`；`build`/`typecheck`/`pack` 与离线 `file:` 安装均已验证（设备端 UI 安装未验证）。
- [x] F. `docs/tasks/06-dump-config.log`：桌面 dump-config 证据（228 行，无重复 id）。
- [x] G. 本文件。

## 已验证的命令与结果

```powershell
# canary（离线，无网络依赖）
pnpm --filter @dsh-instant/plugin-e2e-canary run build      # exit 0 -> dist/{index.js,index.d.ts,client.js,*.map}
pnpm --filter @dsh-instant/plugin-e2e-canary run typecheck  # exit 0（src + test 两个 tsconfig）
pnpm --filter @dsh-instant/plugin-e2e-canary run pack       # exit 0 -> dsh-instant-plugin-e2e-canary-0.1.0-alpha.0.tgz (5.6 KiB)
tar -tzf examples/plugin-e2e-canary/dsh-instant-plugin-e2e-canary-0.1.0-alpha.0.tgz
# package/{dist/client.js,dist/index.js,package.json,dist/index.d.ts,dist/*.map,cordis.patch.yml}

# 离线安装 + bundle 解析（临时 profile，见下方“canary”一节）
pnpm install --offline --ignore-scripts --config.package-import-method=copy   # resolved 0, reused 1, downloaded 0
node runtime-builder/.work/profile-check.mjs                                  # loadProfileDirectory OK, bundle 顺序/补丁路径正确, compatible

# runtime 打包（使用已下载的 stage，不联网）
node runtime-builder/pack-dsh.mjs --reuse-stage
# staged local packages: @dsh-instant/{dsh-android-app,dsh-android-auth,dsh-sandbox-android,
#   dsh-android-shell,dsh-android,dsh-android-bridge,dsh-android-notifications}
# writing dsh-runtime-arm64-v8a.zip (29889 entries, 262.4 MiB uncompressed)  built in 30.7s
# verified ...\dsh-runtime-arm64-v8a.zip
#   artifact 79.0 MiB (dbf4651677947b6a…)   dsh 0.2.3-alpha.3  node 24.23.0  pnpm 11.28.5
#   budget 88.0 MiB (within budget)  checks passed
```

`pack-dsh` 的 `stageLocalPackages` 先对每个本地包跑 `pnpm --filter <name> run build`：task 07/08 的包当时若还没修好，会打印
`pack-dsh: warning: … left out of the runtime; its profile row will not resolve until it builds` 并跳过（bundle 与 auth 始终硬失败）。
本次打包前 `dsh-android-shell` 的 TS 错误已由 task 07 修复，因此 7 个包全部入包。

## 步骤记录

### 1) bundle patch

见 `packages/bundle-android-app/cordis.patch.yml`。上游语义（`vendor/include/src/patch.ts`）：

- `applyPatches` 把根 patch 文件当作**扁平行列表** `mount(data, FILE)`（`:105`、`:134`）。
- 顶层 `- insert:`（无 `id`）直接 `data.push(...clone)`（`:147-148`）→ **根级 insert 就是追加行**（task 07 的读法正确）。
- 带 `id` 的 `insert` 才要求目标是已有 **group** 行：找不到目标 `warn('patch insert: entry %C not found')`（`:141`），
  目标不是 group `warn('patch insert: entry %C is not a group')`（`:142`），命中后 `target.config.push(...)`（`:144-146`）。
  两种读法在各自上下文都成立，本任务的 patch 全部用根级 insert。
- 非 insert patch：必须给 `id`（`:154`），按 id 命中（`:155`），`name` 是**断言**，不一致时
  `patch: name mismatch for %C (expected %C, got %C), skipping`（`:156-158`）；`config` 字段**整体替换**（`:167-169`）。

因此“桌面原生目录选择器关闭、保留 browse”采用：`directory-picker`（auto）行 `disabled: true`，再 `insert` 一对 browse 行
（host `@deepseek-ai/dsh-host-directory-picker-browse` + client `@deepseek-ai/dsh-client-ui-directory-picker-browse`）。

`office-kit`、`session-query-sqlite.openAt: first-search`、`hmr.root: []`、`webserver`、`web-runtime`（含 `publicUrl`）均为 config/disabled 覆盖。
bundle 的 `package.json` 刻意**不写 `engines`**：上游 bundle 都不声明，省略即“兼容”；写一个不含 0.2.3-alpha.3 的范围反而会被
Plugin Manager 的 `evaluatePluginCompatibility` 拒绝。`files` 同时列了 `cordis.patch.yml` 与 `dist`（后者当前没有产物，publish 时忽略）。
`docs/tasks/*.log` 已在 `.gitignore` 加了例外，`06-dump-config.log` 可以直接 `git add`。
`authentication-token` 的关闭仍在 `runtime-builder/android/android-auth.patch.yml`（作为 overlay patch 传给 `runProfile`），
`@dsh-instant/dsh-android-auth` 由 host-bootstrap 在凭据到达后动态挂载——它的 `readSecret` 只能来自 Kotlin 的一次性凭据，
无法写进静态 YAML，这是本任务的“等价无 token 策略”。

**sandbox 行（m00692 要求）**：`sandbox`（`@deepseek-ai/dsh-sandbox-local`）必须 `disabled: true`，否则 Android 上两个 provider
会同时声明 `sandbox` 服务而冲突；`sandbox-policy` 覆盖 `mode`/`workspaceRoot`，避免 base bundle 的 `process.cwd()`
（在设备上是 runtime 安装目录）被当成工作区边界；插入的 `dsh-instant-sandbox-android` 行配置为 `fallback: approval`
（真机 Landlock probe 退出 125，`strict` 会让每次受限调用直接失败；`approval` 同样拒绝，但给出可操作的
`danger-full-access` 升级路径，绝不 unconfined 执行）。

### 2) host-bootstrap.mjs

- 默认 `--profile android`（`Kotlin DshProcess` 尚未传 `android`，见 LEAD TODO 1；显式参数优先）。
- bundled pnpm `packageManager`：`{ command: process.env.DSH_NODE_BIN ?? process.execPath, args: [<runtime>/pnpm.mjs], env }`，
  `env` 固定 `pnpm_config_package_import_method=copy` / `npm_config_package_import_method=copy`、关闭 update-notifier/fund/audit，
  并在 `DSH_HOME` 存在时把 store/cache/state 全部钉到 `$DSH_HOME/pnpm-{store,cache,state}`（Android 上是
  `<filesDir>/dsh-home/pnpm-store`，不是 `<filesDir>/pnpm-store`；如要后者，让 Kotlin 额外导出 `DSH_PNPM_STORE_DIR` 并在此读取）。
  依据：`ProfilePnpmInvocation {command,args,env}` 传给 `runProfile` 后会进入 `profileContext.packageManager`，
  而 plugin-manager 每个 pnpm 调用是 `{...this.profile.packageManager ?? { command: this.pnpmCommand }, timeoutMs}`，
  即 launcher 提供的 `packageManager` **优先于** `pnpmCommand` 配置（`packages/boot/plugin-manager/src/index.ts`）。
  `env` 只作用于这些子进程（`operations.ts`：`environment = { ...scrubbedParentEnv(), ...options.env }`）。
- `enterAgentWorkspace()`：在 `runProfile` 之前 `mkdir -p` 并 `chdir` 到 `resolve($DSH_HOME, '..', 'workspaces', 'default')`，
  即 `<filesDir>/workspaces/default`；profile/patch 路径都是绝对值，chdir 不影响解析。理由：上游 sandbox-policy 用 session cwd，
  不设工作区时 session 会继承 runtime 安装目录（task 07 LEAD TODO 2）。
- `node --check runtime-builder/android/host-bootstrap.mjs` 通过。

### 3) pack-dsh.mjs

- 新增 `LOCAL_PACKAGES`（bundle、auth、sandbox、shell、android、bridge、notifications；task 07/08 的包标 `optional`）
  与 `stageLocalPackages(stage)`：构建后把 `package.json` + `dist/` + `cordis.patch.yml` 复制到
  `<stage>/node_modules/@dsh-instant/<pkg>/`。解析依据：`dsh.profile.bundles` 从 installAnchor 向上找 `node_modules/<name>`
  （`packages/boot/app-boot/src/profile.ts:753-764`），bundle patch 里的行又锚定在声明它的 manifest 上，所以这套 hoist
  让 bundle 与所有 `@dsh-instant/*` 行在设备上**无需 profile 内 pnpm install** 即可解析。
- canary 排除：`LOCAL_PACKAGES` 不含它，且 prune 后 `verifyArchive` 对包含 `plugin-e2e-canary` 的路径报
  `canary example leaked into the runtime`。
- 修复了一个缓存 bug：`isFresh` 原来只比对 lock/ABI/`runtime-builder/android/*`/auth dist 的哈希，改了 bundle patch 也会
  提示 “up to date”。现在新增 `localFingerprint()`（对 `LOCAL_PACKAGES` 全部文件、跳过 `node_modules` 做哈希），
  identity 记录 `local`，manifest 写 `localPackages`，`isFresh` 比对它。

### 4) canary

`examples/plugin-e2e-canary/`：

- `package.json`：`dsh.bundle.patch = ./cordis.patch.yml`（Plugin Manager 拒绝没有 bundle 的包），`dsh.client.platform = web`，
  `files` 含 `dist` 与 `cordis.patch.yml`，**不声明 `engines`/`peerDependencies`**，避免与 0.2.3-alpha.3 的
  `evaluatePluginCompatibility` 冲突。
- host half 零依赖（第三方 tarball 解析不到 `@deepseek-ai/*` 的运行时导出）：手工构造 `ToolDefinition` 对象注册 `canary_echo`
  （返回 `{echo, sessionCount}`），并用 `ctx.effect` + `ctx.webServer.register({kind:'exact', path:'/canary/stats', auth:'required'})`
  返回 `{plugin, generatedAt, sessionCount, sessions:[{id, createdAt}]}`；`inject: ['tools','sessions','webServer']`，
  统计来自真实 `ctx.sessions.list()` / `session.header.createdAt`。
- `./client`：`window.__ModuleLoader__.load({id:'@dsh-instant/plugin-e2e-canary', factory(require){ const React = require('react') … }})`，
  注册 `sidebar.panellist` 图标（order 60）+ 同名 keyed `main` 面板 + `conversation.composer.dock` 按钮；按钮/面板 fetch
  `/canary/stats`（`credentials: 'same-origin'`），展示 canary + session 数。
- 离线安装验证：临时 profile 的 `package.json` 用 `"@dsh-instant/plugin-e2e-canary": "file:../../../examples/...tgz"`，
  `pnpm install --offline` 成功；`loadProfileDirectory('dsh', profileDir, installAnchor)` 读出的 bundle 顺序、补丁路径正确，
  `evaluatePluginCompatibility` 返回 `compatible`。

### 5) AndroidProfile

`android/app/src/main/java/dev/dshinstant/app/runtime/AndroidProfile.kt`：

- `ensureInitialized()` 只补缺失文件，不覆盖用户文件；manifest 键顺序/2 空格/末尾换行对齐上游 `initProfile`
  （`{{name: dsh-profile-android, private: true, dependencies: {}, dsh.profile.bundles}}`），patch 模板与
  `pnpm-workspace.yaml` 模板都逐字节对齐上游 `PROFILE_PATCH_TEMPLATE` / `PROFILE_PNPM_WORKSPACE`。
- 默认 bundle 列表是 `['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@dsh-instant/dsh-android-app']`：
  上游 `PROFILE_TEMPLATES` 不会隐式注入 base/web-app，只有单个 android-app 会得到空 profile。
- `recover()`：把用户 patch 改名为 `cordis.patch.yml.bak-<毫秒>`（冲突加 `-<n>`），**先**写回默认 patch 模板（即使 manifest
  解析失败也留下合法 patch 层），再重写 `dsh.profile.bundles`（保留其它字段）。补丁从不解析，所以 YAML 损坏时也能恢复。
- 单测 `android/app/src/test/java/dev/dshinstant/app/runtime/AndroidProfileTest.kt` 覆盖首次创建、不覆盖已有文件、备份命名、
  manifest 字段保留、坏 manifest 抛 `IOException` 且 patch 模板已恢复、空目录恢复等。

### 6) dump-config（F）

`docs/tasks/06-dump-config.log`，核心命令：

```powershell
$env:DSH_HOME = (Resolve-Path 'runtime-builder\.work\dumphome').Path
node runtime-builder\.work\arm64-v8a\stage\node_modules\@deepseek-ai\dsh\lib\bin.js --profile android --dump-config `
  > runtime-builder\.work\dump-android.yml
node runtime-builder\.work\dumpcheck.mjs runtime-builder\.work\dump-android.yml
```

结果：exit 0，49,295 bytes，228 行，`duplicateTopLevelIds: []`、`anonymousRows: 0`、`missingNames: []`；
`office-kit disabled: true`、`session-query-sqlite {path: ':memory:', openAt: first-search}`、`webserver {host: 127.0.0.1, port: 0}`、
`web-runtime {publicUrl, openBrowser: false, printUrl: false}`、`directory-picker` 关闭、`sandbox` 关闭、
`dsh-instant-*` 七个 Android 行齐全、task 09/10 槽位未泄漏。**没有** `sandbox` 的双 provider（上游行 disabled + 我们的行提供），
也没有重复的服务注册。

## LEAD TODO

> 说明：按 lead 要求，以下文件**没有直接改**。补丁片段是精确的（基于当前工作树），路径均为绝对仓库路径的相对写法。

### 1) `android/app/src/main/java/dev/dshinstant/app/runtime/DshProcess.kt` — profile + capability + DSH_NODE_BIN

```diff
--- a/android/app/src/main/java/dev/dshinstant/app/runtime/DshProcess.kt
+++ b/android/app/src/main/java/dev/dshinstant/app/runtime/DshProcess.kt
@@ -68,7 +68,7 @@
             "--socket-kind",
             "filesystem",
             "--profile",
-            "web",
+            "android",
             "--host",
             "127.0.0.1",
@@ -197,6 +197,8 @@
         environment["DSH_NATIVE_LIB_DIR"] = nativeLibraryDir.absolutePath
         environment["DSH_RUNTIME_DIR"] = paths.current.absolutePath
         environment["LD_LIBRARY_PATH"] = nativeLibraryDir.absolutePath
         environment["DSH_LOG_RING"] = "android"
+        environment["DSH_NODE_BIN"] = File(paths.envBin, "node").absolutePath
+        environment["DSH_ANDROID_CAPABILITY_SOCKET"] = paths.capabilitySocketFile.absolutePath
         return environment
```

配套 `android/app/src/main/java/dev/dshinstant/app/runtime/RuntimePaths.kt`（与 task 08 的 `CapabilityRuntime.socketPath`
必须指向同一路径；建议让 task 08 直接引用这里，而不是各自拼字符串）：

```diff
@@
     val envIpc = File(env, "ipc")
+    /** Capability channel directory (task 08's server creates it 0700). */
+    val capabilityIpc = File(filesDir, "capability-ipc")
+    /** Filesystem socket the Node bridge dials; the path is non-secret and passed by env. */
+    val capabilitySocketFile = File(capabilityIpc, "capability.sock")
     val home = File(filesDir, "dsh-home")
```

`DshProcessSpecTest.kt` 的断言随之改为：

```diff
-        assertTrue("--profile web" in joinPair(arguments, "--profile"))
+        assertTrue("--profile android" in joinPair(arguments, "--profile"))
+        assertEquals(File(paths.envBin, "node").absolutePath, spec.environment["DSH_NODE_BIN"])
```

`DSH_NODE_BIN` 是必需的：host-bootstrap 用它作为 bundled pnpm 的 `command`（`libdsh_node.so` 没有执行位；
`process.execPath` 回退只适合桌面调试）。

### 2) `android/app/src/main/java/dev/dshinstant/app/runtime/DshHostService.kt` — profile 初始化 + 安全模式恢复

```diff
@@ class DshHostService : Service() {
     private lateinit var installer: RuntimeInstaller
+    private lateinit var profile: AndroidProfile
@@
         hostRunner = DshProcess(paths, File(applicationInfo.nativeLibraryDir), logs)
+        profile = AndroidProfile(paths.home)
+        try {
+            profile.ensureInitialized()
+        } catch (exception: IOException) {
+            publish(RuntimeState.Failed(FailureCode.PROFILE_INIT_FAILED, exception.message ?: "profile init failed"))
+        }
         createNotificationChannel()
         currentState = readInstalledState()
```

`onClientMessage` 增加路由（与现有 `MSG_RESET -> requestReset()` 同一个 `when`）：

```diff
             MSG_STOP -> requestStop()
             MSG_RESTART -> requestRestart()
             MSG_RESET -> requestReset()
+            MSG_RECOVER_PROFILE -> requestRecoverProfile()
```

新增方法（放在 `requestReset()` 之后；`work` 是串行 executor，`requestStart()` 会排队到下一个任务）：

```kotlin
    /** Safe-mode recovery: move the profile patch aside, then restart with the defaults. Runs on [work]. */
    private fun requestRecoverProfile() {
        work.execute {
            val recovery = try {
                profile.recover()
            } catch (exception: IOException) {
                logs.append("[profile] recovery failed: ${exception.message}")
                publish(RuntimeState.Failed(FailureCode.PROFILE_INIT_FAILED, exception.message ?: "profile recovery failed"))
                return@execute
            }
            logs.append("[profile] recovered; backup=${recovery.backup?.name ?: "none"}")
            forEachSubscriber { reply ->
                val message = Message.obtain(null, MSG_PROFILE_RECOVERED)
                message.data.putString(EXTRA_PROFILE_BACKUP, recovery.backup?.absolutePath)
                reply.send(message)
            }
            requestStart()
        }
    }
```

（`forEachSubscriber` 用文件里已有的 subscriber 遍历写法替换；`reply` 是 `Messenger`。）

### 3) `android/app/src/main/java/dev/dshinstant/app/runtime/RuntimeContract.kt`

```diff
      const val MSG_RESTART = 7
+    /** Client asks the service to run AndroidProfile.recover() and restart. */
+    const val MSG_RECOVER_PROFILE = 8
@@
      const val MSG_AUTH_SESSION = 103
+    const val MSG_PROFILE_RECOVERED = 104
@@
      const val EXTRA_AUTH_CREDENTIAL = "authCredential"
+    /** Absolute path of the patch backup produced by safe-mode recovery, or null. */
+    const val EXTRA_PROFILE_BACKUP = "profileBackup"
```

### 4) `android/app/src/main/java/dev/dshinstant/app/runtime/RuntimeState.kt`

```diff
     HANDSHAKE_FAILED("handshake-failed"),
+    /** The Android profile could not be created or recovered. */
+    PROFILE_INIT_FAILED("profile-init-failed"),
```

若 `FailureCode.fromWire` 是 `when` 而不是 `entries.firstOrNull { it.wire == value }`，同处补一个分支。

### 5) `android/app/src/main/java/dev/dshinstant/app/runtime/RuntimeClient.kt` + `shell/BootLoadingPage.kt` + `shell/MainActivity.kt`

`RuntimeClient`：

```diff
+    /** Ask the service to recover the Android profile (safe mode) and restart. */
+    fun recoverProfile() {
+        send(Message.obtain(null, RuntimeContract.MSG_RECOVER_PROFILE))
+    }
@@ handler 的 when (message.what) {
             MSG_AUTH_SESSION -> onAuthSession?.invoke(readAuthSession(message.data))
+            MSG_PROFILE_RECOVERED -> onProfileRecovered?.invoke(message.data.getString(EXTRA_PROFILE_BACKUP))
@@
+    /** Called with the backup path of the recovered profile patch (null when there was none). */
+    var onProfileRecovered: ((String?) -> Unit)? = null
```

`BootLoadingPage.kt`（`Bridge` 与 `BootBridge` 各加一个方法）：

```diff
+        /** User tapped 安全模式恢复. */
+        fun recover()
@@
+        @JavascriptInterface
+        fun recover() = bridge.recover()
```

`MainActivity.kt`：

```diff
     private val bootBridge = object : BootLoadingPage.Bridge {
         override fun retry() = runtime.start()
         override fun reset() = runtime.reset()
+        override fun recover() = runtime.recoverProfile()
         override fun requestLogs() = runtime.requestLogs()
     }
@@ onCreate 里其它 runtime 回调旁边
+        runtime.onProfileRecovered = { backup ->
+            toast(if (backup == null) getString(R.string.toast_profile_recovered_no_backup)
+                  else getString(R.string.toast_profile_recovered, backup))
+        }
+        // capability host (task 08): the server lives in the app process, not in :host —
+        // task 08 notes forbid ensureStarted() from DshHostService (it would bind a second server).
+        CapabilityRuntime.ensureStarted(applicationContext)
```

`onPageFinished` 的 `bootPage.pushState(view, lastRuntimeState)` 不变；恢复按钮由 boot 页自己调用 `DshHost.recover()`。

### 6) `android/app/src/main/assets/boot-loading/index.html`

```diff
       <button id="reset" class="danger hidden" type="button">重置运行时</button>
+      <button id="recover" class="danger hidden" type="button">安全模式恢复</button>
       <button id="toggleLogs" type="button">查看日志</button>
@@ elements.reset.addEventListener 之后
+      elements.recover.addEventListener("click", function () {
+        if (!window.confirm("安全模式会把当前 profile 补丁备份为 cordis.patch.yml.bak-<时间戳>，"
+          + "并用默认补丁重启。会话、凭据和已解压的运行时都会保留。继续？")) return;
+        finished = false;
+        started = Date.now();
+        elements.errorCard.classList.add("hidden");
+        elements.phase.classList.remove("failed");
+        elements.phaseText.textContent = "正在恢复 profile…";
+        showActions(false);
+        setProgress(0, true);
+        if (window.DshBoot) window.DshBoot.recover();
+      });
```

`showActions(on)` 里现有的 `elements.reset.classList.toggle("hidden", !on)` 旁加一行 `elements.recover.classList.toggle("hidden", !on)`；
`elements.recover` 需要加进页面顶部的元素缓存。

### 7) `android/app/src/main/res/values/strings.xml`

```xml
    <string name="boot_recover">安全模式恢复</string>
    <string name="boot_recover_confirm">安全模式会把当前 profile 补丁备份为 cordis.patch.yml.bak-&lt;时间戳&gt;，并用默认补丁重启。会话、凭据和已解压的运行时都会保留。继续？</string>
    <string name="toast_profile_recovered">已备份 profile 补丁：%1$s</string>
    <string name="toast_profile_recovered_no_backup">profile 没有可备份的补丁，已写入默认补丁</string>
```

### 8) 风险与未验证项（诚实清单）

- **未验证**：Kotlin 编辑（LEAD TODO 1–7）编译/单测；APK 构建；真机启动（含 profile 初始化、sandbox 行、capability socket）；
  Plugin Manager 在设备的真实安装（本机只验证了 `file:`/离线解析路径，以及 dump-config 中补丁可解析）；HMR 热重载后侧栏面板出现；
  安全模式按钮端到端；pnpm 子进程在 Android 上实际运行（`pnpm.mjs` 需要 `libdsh_node.so` 与 store 可写）。
- **依赖 task 08**：`CapabilityRuntime` 的类名/入口以 task 08 的最终实现为准（本文件只按 `docs/tasks/08-implementation-notes.md:112-122`
  的 `socketPath`/`ensureStarted` 命名写片段）。若 task 08 改了 socket 路径，`RuntimePaths.capabilitySocketFile` 必须同步。
- **pnpm store 位置**：当前实现在 `$DSH_HOME/pnpm-store` = `<filesDir>/dsh-home/pnpm-store`；任务书原文写
  `<filesDir>/pnpm-store`。若要严格一致，让 Kotlin 导出 `DSH_PNPM_STORE_DIR`/`DSH_PNPM_CACHE_DIR`，host-bootstrap 优先读取。
- **ROWS 顺序**：`dsh-instant-android-shell` 等 task 07/08 行是 ACTIVE 的；如果某个包在打包时尚无可用的 `dist/index.js`，
  `pack-dsh` 会打印 warning 并跳过，该行在设备上会在加载时报解析失败。打 APK 前请确认打包输出里 7 个包都在
  `staged local packages:` 行（当前是全部 7 个）。
- **canary 设备安装**：设备上没有 CLI，UI 的安装 spec 需要能把 tarball 放进 profile 目录并相对解析。建议步骤（未验证）：
  ```powershell
  adb push examples/plugin-e2e-canary/dsh-instant-plugin-e2e-canary-0.1.0-alpha.0.tgz /data/local/tmp/
  adb shell run-as dev.dshinstant.app cp /data/local/tmp/dsh-instant-plugin-e2e-canary-0.1.0-alpha.0.tgz \
      files/dsh-home/profiles/android/
  # Web UI -> 插件 -> 安装 ./dsh-instant-plugin-e2e-canary-0.1.0-alpha.0.tgz（pnpm 会把 ./ 锚定到 profile 目录）
  ```
  安装后 `dsh.profile.bundles` 末尾应出现 `@dsh-instant/plugin-e2e-canary`，且 `cordis.patch.yml` 插入行生效。
- **未改** `docs/upstream-prs.md` 与 task 07/08 任何文件；sandbox 行是 lead 在 m00692 明确要求我加的。
