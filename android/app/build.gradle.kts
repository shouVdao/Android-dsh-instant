plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "dev.dshinstant.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.dshinstant.app"
        minSdk = 29
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0-alpha.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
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
                throw GradleException("dsh-instant: no packaged runtime at $packagedRuntime — $hint")
            }
            logger.warn("dsh-instant: no packaged runtime at $packagedRuntime — $hint")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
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
