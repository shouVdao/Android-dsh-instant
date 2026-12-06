# 发布、签名与回滚手册（Release Runbook）

本文档定义 `Android-dsh-instant` 的版本号规范、固定发布签名密钥管理、本地与 CI 发布流程、产物门禁与故障回滚步骤（对应架构决策 D2 / D4 与任务 11）。

---

## 1. 版本号规则

| 字段 | 规则 | 示例 |
| --- | --- | --- |
| `versionName` | SemVer 2.0.0（`MAJOR.MINOR.PATCH[-prerelease]`）；预发布版本严格低于同号正式版 | `0.1.0-alpha.0` → `0.1.0` → `0.2.0` |
| `versionCode` | 单调递增正整数（Android 强制要求覆盖安装必须严格大于已安装版本） | 本地测试 `1, 2, 3…`；CI 发布 `YYMMDDHHMM`（UTC） |
| Git Tag | `v<versionName>` | `v0.1.0`、`v0.2.0-rc.1` |
| 主 APK 资产名 | `android-dsh-instant-<versionName>-arm64-v8a.apk`（可选 `x86_64`） | `android-dsh-instant-0.1.0-arm64-v8a.apk` |
| 可选 Linux Rootfs | `linux-userland-rootfs-arm64.tar.zst`（**绝不打包进主 APK**） | 独立 Release 资产，由插件按需下载并强制 SHA-256 校验 |

- **单调性红线**：每次对外发版都必须同时递增 `versionName` 与 `versionCode`。Android 系统会拒绝同号或降级覆盖安装，App 内更新检查器（`UpdatePolicy.isUpgrade`）亦只接受 `versionCode` 严格递增的新版本。

---

## 2. 发布签名密钥保管（不可更换警示）

> [!CAUTION]
> **正式发布密钥一旦对外发布绝对不可丢失、不可随意更换、不可提交至 Git 仓库。**
> Android 覆盖安装强制校验新旧 APK 的签名证书一致；App 内自更新（`ApkVerifier`）也会在调起系统安装器前比对签名指纹并拒绝不一致的 APK。若丢失或更换签名密钥，**所有已安装用户都必须先卸载旧版（清空全部本地对话、凭据与已安装插件）再重新安装**。

### 2.1 生成固定发布密钥（仅执行一次并离线多份备份）

```powershell
keytool -genkeypair -v `
  -keystore "$HOME\keys\dsh-instant-release.jks" `
  -keyalg RSA -keysize 4096 -validity 36500 `
  -alias dsh-instant `
  -dname "CN=DSH Instant Release, O=DSH Instant, C=US"
```

立即记录证书 SHA-256 指纹并在安全离线介质备份 `.jks` 与口令：

```powershell
keytool -list -v -keystore "$HOME\keys\dsh-instant-release.jks" -alias dsh-instant
```

### 2.2 本地构建配置（`android/key.properties` — 已加入 `.gitignore`）

```properties
storeFile=C:/Users/<you>/keys/dsh-instant-release.jks
storePassword=<store-password>
keyAlias=dsh-instant
keyPassword=<key-password>
```

也可通过环境变量提供（优先于 `key.properties`）：
- `DSH_RELEASE_STORE_FILE`
- `DSH_RELEASE_STORE_PASSWORD`
- `DSH_RELEASE_KEY_ALIAS`
- `DSH_RELEASE_KEY_PASSWORD`

### 2.3 GitHub Actions Secrets（`.github/workflows/release.yml`）

在仓库 Settings → Secrets and variables → Actions 中配置以下 4 个 Secret（CI 仅在运行时解码至 `0600` 临时文件，退出即 `shred -u`，严禁打印至日志）：

| Secret 名称 | 内容 |
| --- | --- |
| `DSH_RELEASE_KEYSTORE_BASE64` | `base64 -w0 dsh-instant-release.jks` 的单行输出 |
| `DSH_RELEASE_STORE_PASSWORD` | Keystore 密码 |
| `DSH_RELEASE_KEY_ALIAS` | 密钥别名（如 `dsh-instant`） |
| `DSH_RELEASE_KEY_PASSWORD` | 密钥密码 |

---

## 3. 本地发布构建与自动化门禁

```powershell
# 1. 工作区类型检查、单测、Schema 同步与 Workflow SHA 钉死检查
pnpm run build
pnpm run verify

# 2. 打包 arm64 运行时与可选 Linux 环境资产
node runtime-builder/pack-dsh.mjs --abi arm64-v8a
python runtime-builder/linux-userland/build-tawcroot.py --abi arm64-v8a
python runtime-builder/linux-userland/build-rootfs.py --abi arm64-v8a

# 3. 构建并校验 Release 签名 APK（确保已配置 android/key.properties 或 DSH_RELEASE_* 环境变量）
cd android
.\gradlew.bat :app:testArm64ReleaseUnitTest :app:lintArm64Release :app:assembleArm64Release `
  -PdshVersionName=0.1.0 -PdshVersionCode=2
cd ..

# 4. 执行 APK 体积、架构纯净、签名与密钥泄露门禁
node tooling/verify-release-apk.mjs android/app/build/outputs/apk/arm64/release/app-arm64-release.apk
```

`tooling/verify-release-apk.mjs` 强制断言以下全部门禁（任一失败退出码非 0）：
1. `apksigner verify --verbose --print-certs` 验证通过（v1/v2/v3）且证书非 `CN=Android Debug`；
2. `debuggable=false`、`targetSdk >= 35`、`android:extractNativeLibs=true`（`useLegacyPackaging = true`）；
3. `lib/` 下仅含 `arm64-v8a`，无跨架构 `.so`，无 `libdsh_test_addon.so`；
4. APK 及内嵌 `dsh-runtime-arm64-v8a.zip` 中不含 `.env`、`*.jks`、`*.keystore`、`key.properties` 或私钥；
5. 不含 Linux rootfs（`*.tar.zst` / `rootfs`），体积低于预算上限并打印精确 MiB 数。

---

## 4. CI 发布与元数据规范

推送语义化 tag（`git tag v0.1.0 && git push origin v0.1.0`）或在 GitHub Actions 手动触发 `Release` workflow，将自动执行：
1. `verify`：全量 TypeScript / Vitest / Tooling / Schema / Workflow 40 位 SHA 校验；
2. `build-linux-userland`：产出 `libdsh_tawcroot.so` 与独立的 `linux-userland-rootfs-arm64.tar.zst`；
3. `build-apk-arm64`：使用 Secrets 中固定密钥签名构建 `android-dsh-instant-<version>-arm64-v8a.apk`，跑完 release 单测、lint 与 `verify-release-apk.mjs`；
4. `publish`（唯一拥有 `contents: write` 权限的 job）：运行 `tooling/generate-release-metadata.mjs` 生成 `SHA256SUMS.txt` 与 `latest.json` 并发布 GitHub Release。

### `latest.json` 结构（App 内更新检查契约）

```json
{
  "schema": 1,
  "version": "0.2.0",
  "versionCode": 2,
  "sha256": "<64-hex-sha256-of-arm64-apk>",
  "apkUrl": "https://github.com/shouVdao/Android-dsh-instant/releases/download/v0.2.0/android-dsh-instant-0.2.0-arm64-v8a.apk",
  "sizeBytes": 115000000,
  "releaseNotes": "Release highlights...",
  "minAndroidApi": 29,
  "assets": {
    "arm64-v8a": {
      "name": "android-dsh-instant-0.2.0-arm64-v8a.apk",
      "apkUrl": "https://github.com/shouVdao/Android-dsh-instant/releases/download/v0.2.0/android-dsh-instant-0.2.0-arm64-v8a.apk",
      "sha256": "<64-hex>",
      "sizeBytes": 115000000
    }
  },
  "rootfs": {
    "name": "linux-userland-rootfs-arm64.tar.zst",
    "url": "https://github.com/shouVdao/Android-dsh-instant/releases/download/v0.2.0/linux-userland-rootfs-arm64.tar.zst",
    "sha256": "<64-hex>",
    "sizeBytes": 22371575
  }
}
```

App 内更新安全链（`dev.dshinstant.app.update`）：
- 默认仅请求固定官方 HTTPS `latest.json`（支持手动检查与可关闭的启动检查）；
- 下载至私有缓存目录 `<cacheDir>/updates/`，**强制校验 64 位 SHA-256**（任何不匹配立即删除 `.part` 并报错）；
- 调起安装前再校验 `packageName`、单调递增 `versionCode` 与**签名证书指纹一致**（支持 v3 密钥轮换 lineage；不一致立即删除文件并拒绝）；
- 仅通过只读 `UpdateFileProvider`（严格限定 `<cacheDir>/updates/*.apk`）配合 `ACTION_INSTALL_PACKAGE` 交由系统安装器确认安装，**绝不静默安装**。

---

## 5. 故障回滚手册

若某个已发布版本存在严重回归，按以下步骤止血：

1. **立即撤下最新 Release 指针**（将问题版本转为 Draft，GitHub 的 `releases/latest/download/latest.json` 会自动回指上一个已发布的稳定版）：
   ```powershell
   gh release edit v<bad-version> --draft=true
   ```
2. **验证回滚生效**：
   ```powershell
   curl -fsSL https://github.com/shouVdao/Android-dsh-instant/releases/latest/download/latest.json
   ```
   确认返回的 `version`、`versionCode` 与 `sha256` 已恢复为上一个稳定版本。
3. **发布修复版本（绝不复用旧版本号）**：
   - 已升级到问题版本的设备由于 Android 禁止降级，无法覆盖安装更低 `versionCode` 的旧包；
   - 修复后递增 `versionName` 与 `versionCode`（如 `0.2.1`），重新走完整签名构建与门禁发布。
4. **若需彻底删除未扩散的误发 tag**：
   ```powershell
   gh release delete v<bad-version> --cleanup-tag --yes
   ```
