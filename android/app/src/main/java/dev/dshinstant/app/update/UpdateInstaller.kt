package dev.dshinstant.app.update

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.io.File

/**
 * Launches the Android system package installer via `ACTION_INSTALL_PACKAGE` +
 * [UpdateFileProvider] grant (`FLAG_GRANT_READ_URI_PERMISSION`) and guides the user
 * through `REQUEST_INSTALL_PACKAGES` permission when missing (Task 11 §2.2).
 *
 * Never attempts silent installation.
 */
object UpdateInstaller {
    fun canRequestPackageInstalls(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()

    fun openInstallPermissionSettings(activity: Activity): Boolean {
        val candidates = listOf(
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")),
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${activity.packageName}")),
        )
        for (intent in candidates) {
            if (runCatching { activity.startActivity(intent) }.isSuccess) return true
        }
        return false
    }

    @Suppress("DEPRECATION")
    fun createInstallIntent(context: Context, verifiedApk: File): Intent {
        val contentUri = UpdateFileProvider.contentUriFor(context, verifiedApk)
        return Intent(Intent.ACTION_INSTALL_PACKAGE).apply {
            setDataAndType(contentUri, UpdateFileProvider.APK_MIME_TYPE)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
            putExtra(Intent.EXTRA_INSTALLER_PACKAGE_NAME, context.packageName)
        }
    }

    fun launchSystemInstaller(activity: Activity, verifiedApk: File): Boolean {
        val primary = createInstallIntent(activity, verifiedApk)
        if (runCatching { activity.startActivity(primary) }.isSuccess) return true
        val fallback = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(UpdateFileProvider.contentUriFor(activity, verifiedApk), UpdateFileProvider.APK_MIME_TYPE)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return runCatching { activity.startActivity(fallback) }.isSuccess
    }
}
