// Optional Aliyun mirror routing for developers behind the GFW:
//   DSH_MAVEN_MIRRORS=1 ./gradlew ...   (CI leaves it unset and uses the official
//   repositories below, so the committed build never depends on a third-party mirror).
// Note: top-level helpers are NOT visible inside pluginManagement (Kotlin DSL
// compiles that block in a separate stage), hence the inline `if` in both blocks.

pluginManagement {
    repositories {
        if (System.getenv("DSH_MAVEN_MIRRORS") == "1") {
            maven { url = uri("https://maven.aliyun.com/repository/google") }
            maven { url = uri("https://maven.aliyun.com/repository/public") }
        }
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        if (System.getenv("DSH_MAVEN_MIRRORS") == "1") {
            maven { url = uri("https://maven.aliyun.com/repository/google") }
            maven { url = uri("https://maven.aliyun.com/repository/public") }
        }
        google()
        mavenCentral()
    }
}

rootProject.name = "android-dsh-instant"
include(":app")
