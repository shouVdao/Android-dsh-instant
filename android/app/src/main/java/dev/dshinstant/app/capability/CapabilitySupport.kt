package dev.dshinstant.app.capability

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.os.Vibrator
import android.os.VibrationEffect
import org.json.JSONArray
import org.json.JSONObject

internal object CapabilityJson {
    fun sanitize(value: String?, max: Int): String {
        val input = value ?: return ""
        val builder = StringBuilder(minOf(input.length, max))
        for (character in input) {
            if (builder.length >= max) break
            if (character == '\n' || character == '\r' || character == '\t') {
                builder.append(' ')
            } else if (!character.isISOControl()) {
                builder.append(character)
            }
        }
        return builder.toString().trim()
    }

    fun stringArray(params: JSONObject?, name: String): Array<String> {
        val raw = params?.opt(name) ?: return emptyArray()
        if (raw !is JSONArray) throw invalidParams("$name must be an array")
        if (raw.length() > 16) throw invalidParams("$name has too many entries")
        val result = ArrayList<String>(raw.length())
        for (index in 0 until raw.length()) {
            val item = raw.opt(index)
            if (item !is String) throw invalidParams("$name entries must be strings")
            val trimmed = item.trim()
            if (trimmed.isEmpty() || trimmed.length > 128) throw invalidParams("$name entry is invalid")
            result.add(trimmed)
        }
        return result.toTypedArray()
    }

    fun readString(params: JSONObject?, name: String, max: Int): String? {
        val value = params?.opt(name)
        if (value !is String) return null
        if (value.length > max) throw invalidParams("$name is too long")
        return value
    }
}

internal class CapabilityClipboard(private val context: Context) {
    private val manager: ClipboardManager? =
        context.getSystemService(ClipboardManager::class.java)

    fun readText(): JSONObject {
        val clip = manager?.primaryClip
        if (clip == null || clip.itemCount == 0) return JSONObject().put("text", "")
        val text = clip.getItemAt(0).coerceToText(context)?.toString().orEmpty()
        if (text.length > CapabilityContract.MAX_CLIPBOARD_CHARS) {
            throw CapabilityException(
                CapabilityContract.ERROR_PAYLOAD_TOO_LARGE,
                "clipboard text exceeds ${CapabilityContract.MAX_CLIPBOARD_CHARS} characters",
            )
        }
        return JSONObject().put("text", text)
    }

    fun writeText(text: String): JSONObject {
        if (text.length > CapabilityContract.MAX_CLIPBOARD_CHARS) {
            throw CapabilityException(
                CapabilityContract.ERROR_PAYLOAD_TOO_LARGE,
                "clipboard text exceeds ${CapabilityContract.MAX_CLIPBOARD_CHARS} characters",
            )
        }
        val manager = manager ?: throw CapabilityException(
            CapabilityContract.ERROR_UNAVAILABLE,
            "clipboard service is unavailable",
        )
        manager.setPrimaryClip(ClipData.newPlainText("DSH", text))
        return JSONObject()
    }
}

internal class CapabilityHaptics(private val context: Context) {
    private val vibrator: Vibrator? = context.getSystemService(Vibrator::class.java)

    fun impact(style: String): JSONObject {
        val vibrator = vibrator ?: throw CapabilityException(
            CapabilityContract.ERROR_UNAVAILABLE,
            "haptics are unavailable on this device",
        )
        if (!vibrator.hasVibrator()) {
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "device has no vibrator")
        }
        val (durationMs, amplitude) = when (style) {
            "light" -> 8L to 60
            "medium" -> 14L to 120
            "heavy" -> 24L to 200
            "rigid" -> 10L to 180
            "soft" -> 16L to 70
            else -> throw invalidParams("unknown haptics style")
        }
        if (vibrator.hasAmplitudeControl()) {
            vibrator.vibrate(VibrationEffect.createOneShot(durationMs, amplitude))
        } else {
            vibrator.vibrate(VibrationEffect.createOneShot(durationMs, VibrationEffect.DEFAULT_AMPLITUDE))
        }
        return JSONObject()
    }
}

internal class CapabilityDeviceInfo(private val context: Context) {
    fun info(): JSONObject {
        val packageInfo = try {
            context.packageManager.getPackageInfo(context.packageName, 0)
        } catch (error: PackageManager.NameNotFoundException) {
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "package metadata is unavailable")
        }
        val metrics = context.resources.displayMetrics
        val configuration = context.resources.configuration
        val uiMode = configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        val locale = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            configuration.locales.get(0)?.toLanguageTag() ?: "und"
        } else {
            @Suppress("DEPRECATION")
            configuration.locale.toLanguageTag()
        }
        val abis = JSONArray()
        Build.SUPPORTED_ABIS.filter { it.isNotBlank() }.take(4).forEach { abis.put(it) }
        return JSONObject().apply {
            put("platform", "android")
            put("sdkInt", Build.VERSION.SDK_INT)
            put("release", CapabilityJson.sanitize(Build.VERSION.RELEASE, 32))
            put("manufacturer", CapabilityJson.sanitize(Build.MANUFACTURER, 64))
            put("model", CapabilityJson.sanitize(Build.MODEL, 64))
            put("supportedAbis", abis)
            put("appVersionName", CapabilityJson.sanitize(packageInfo.versionName ?: "unknown", 64))
            put("appVersionCode", versionCode(packageInfo))
            put("screenWidthPx", metrics.widthPixels)
            put("screenHeightPx", metrics.heightPixels)
            put("densityDpi", metrics.densityDpi)
            put("orientation", if (configuration.orientation == Configuration.ORIENTATION_LANDSCAPE) {
                "landscape"
            } else {
                "portrait"
            })
            put("locale", CapabilityJson.sanitize(locale, 32))
            put("nightMode", uiMode == Configuration.UI_MODE_NIGHT_YES)
            put("appState", if (AppVisibility.isBackground(context)) "background" else "foreground")
        }
    }

    @Suppress("DEPRECATION")
    private fun versionCode(packageInfo: android.content.pm.PackageInfo): Long {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            packageInfo.longVersionCode
        } else {
            packageInfo.versionCode.toLong()
        }
    }
}
