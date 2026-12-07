import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
}

val keyProperties = Properties().apply {
    val file = rootProject.file("key.properties")
    if (file.isFile) {
        file.inputStream().use { load(it) }
    }
}

fun signingProp(envName: String, propName: String): String? =
    System.getenv(envName)?.takeIf { it.isNotBlank() }
        ?: keyProperties.getProperty(propName)?.takeIf { it.isNotBlank() }

val releaseStoreFilePath = signingProp("DSH_RELEASE_STORE_FILE", "storeFile")
val releaseStorePassword = signingProp("DSH_RELEASE_STORE_PASSWORD", "storePassword")
val releaseKeyAlias = signingProp("DSH_RELEASE_KEY_ALIAS", "keyAlias")
val releaseKeyPassword = signingProp("DSH_RELEASE_KEY_PASSWORD", "keyPassword")
val hasReleaseSigning = !releaseStoreFilePath.isNullOrBlank() &&
    !releaseStorePassword.isNullOrBlank() &&
    !releaseKeyAlias.isNullOrBlank() &&
    !releaseKeyPassword.isNullOrBlank()

val resolvedVersionCode = (project.findProperty("dshVersionCode") as String?)?.toIntOrNull()
    ?: System.getenv("DSH_VERSION_CODE")?.toIntOrNull()
    ?: 1
val resolvedVersionName = (project.findProperty("dshVersionName") as String?)?.takeIf { it.isNotBlank() }
    ?: System.getenv("DSH_VERSION_NAME")?.takeIf { it.isNotBlank() }
    ?: "0.1.0-alpha.0"

android {
    namespace = "dev.dshinstant.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.dshinstant.app"
        minSdk = 29
        targetSdk = 35
        versionCode = resolvedVersionCode
        versionName = resolvedVersionName
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseStoreFilePath!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    flavorDimensions += "abi"
    productFlavors {
        create("arm64") {
            dimension = "abi"
            ndk {
                abiFilters += "arm64-v8a"
            }
        }
        create("x86_64") {
            dimension = "abi"
            ndk {
                abiFilters += "x86_64"
            }
        }
    }

    packaging {
        jniLibs {
            // Deliverable constraint: lib/<abi>/... stays readable for device-side tooling.
            useLegacyPackaging = true
        }
    }

    androidResources {
        // The packaged runtime is already a deflated zip; storing it avoids compressing it twice
        // and keeps `assets.open()` a plain stream on every API level.
        noCompress += "zip"
    }

    lint {
        abortOnError = true
        checkReleaseBuilds = true
        // REQUEST_INSTALL_PACKAGES is required for GitHub Release self-update (Task 11 §2.2),
        // MANAGE_EXTERNAL_STORAGE enables POSIX access to user-picked shared-storage workspaces
        // (GitHub Release distribution, not Play), and the shell targets API 35.
        disable += setOf("RequestInstallPackagesPolicy", "ScopedStorage", "ExpiredTargetSdkVersion")
    }

    sourceSets {
        /**
         * Runtime produced by `node runtime-builder/pack-dsh.mjs --abi <abi>`.
         *
         * The directory is generated and git-ignored. A debug build without it (the CI job
         * that only compiles the shell) still succeeds and simply reports "no packaged
         * runtime for this ABI" on the device. A release build without it fails here
         * instead of shipping an APK whose local engine can never start — the acceptance
         * report for task 04 §5.1 requires the runtime asset to be inside the APK.
         */
        val packagedRuntime = file("../../runtime-builder/out/android-assets")
        if (packagedRuntime.isDirectory) {
            getByName("main").assets.directories.add(packagedRuntime.absolutePath)
        } else {
            val releaseRequested = gradle.startParameter.taskNames.any { task ->
                task.contains("Release", ignoreCase = true)
            }
            val hint = "run `node runtime-builder/pack-dsh.mjs --abi <abi>` first"
            if (releaseRequested) {
                throw GradleException("android-dsh-instant: no packaged runtime at $packagedRuntime — $hint")
            }
            logger.warn("android-dsh-instant: no packaged runtime at $packagedRuntime — $hint")
        }

        // Release/main native binaries staged by runtime-builder (Node 24, bash, busybox, rg,
        // landlock-run, system_addon) plus optional tiny libdsh_tawcroot.so (~100 KiB).
        val runtimeJniLibs = file("../../runtime-builder/out/jniLibs")
        if (runtimeJniLibs.isDirectory) {
            getByName("main").jniLibs.directories.add(runtimeJniLibs.absolutePath)
        }
        val tawcrootJniLibs = file("../../runtime-builder/out/linux-userland/jniLibs")
        if (tawcrootJniLibs.isDirectory) {
            getByName("main").jniLibs.directories.add(tawcrootJniLibs.absolutePath)
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

androidComponents {
    beforeVariants { variantBuilder ->
        variantBuilder.hostTests[com.android.build.api.variant.HostTestBuilder.UNIT_TEST_TYPE]?.enable = true
    }
}

dependencies {
    // Foreground service state is published as StateFlow to the loading page.
    implementation(libs.kotlinx.coroutines.android)
    // Task 08: QR decoding only (camera preview uses platform Camera2 APIs).
    implementation(libs.zxing.core)
    testImplementation(libs.junit)
    testImplementation(libs.org.json)
}
