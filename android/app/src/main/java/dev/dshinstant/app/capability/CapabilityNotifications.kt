package dev.dshinstant.app.capability

import android.Manifest
import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationChannelGroup
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import dev.dshinstant.app.R
import org.json.JSONObject
import java.time.Instant

/**
 * Notification posting used by `notifications.post`.
 *
 * Foreground suppression is enforced here (the JS caller cannot override it).
 * Notification payloads are never logged: titles/bodies are user-facing strings
 * and may contain session names.
 */
internal class CapabilityNotifications(private val context: Context) {
    private val manager: NotificationManager? =
        context.getSystemService(NotificationManager::class.java)

    fun ensureChannel() {
        val manager = manager ?: return
        manager.createNotificationChannelGroup(
            NotificationChannelGroup(
                CapabilityContract.NOTIFICATION_GROUP,
                CapabilityContract.NOTIFICATION_CHANNEL_NAME,
            ),
        )
        val channel = NotificationChannel(
            CapabilityContract.NOTIFICATION_CHANNEL_ID,
            CapabilityContract.NOTIFICATION_CHANNEL_NAME,
            NotificationManager.IMPORTANCE_DEFAULT,
        )
        channel.group = CapabilityContract.NOTIFICATION_GROUP
        manager.createNotificationChannel(channel)
    }

    fun post(params: JSONObject?): JSONObject {
        ensureChannel()
        val title = readTitle(params)
        val body = readBody(params)
        val key = optionalString(params, "key", 128)
        val sessionId = optionalString(params, "sessionId", 128)
        val category = normalizeCategory(optionalString(params, "category", 32))
        val onlyWhenBackground = params?.optBoolean("onlyWhenBackground", true) ?: true

        if (onlyWhenBackground && !AppVisibility.isBackground(context)) {
            return JSONObject()
                .put("posted", false)
                .put("suppressedBy", "foreground")
        }
        val manager = manager
            ?: return JSONObject().put("posted", false).put("suppressedBy", "service-unavailable")
        if (!notificationsAllowed()) {
            return JSONObject().put("posted", false).put("suppressedBy", "permission-denied")
        }

        val id = notificationId(key)
        val intent = Intent(context, NotificationClickReceiver::class.java).apply {
            action = NotificationClickReceiver.ACTION_NOTIFICATION_CLICK
            putExtra(CapabilityContract.EXTRA_NOTIFICATION_ID, id)
            putExtra(CapabilityContract.EXTRA_CLICKED_AT, Instant.now().toString())
            if (key != null) putExtra(CapabilityContract.EXTRA_NOTIFICATION_KEY, key)
            if (sessionId != null) putExtra(CapabilityContract.EXTRA_SESSION_ID, sessionId)
            if (category != null) putExtra(CapabilityContract.EXTRA_CATEGORY, category)
        }
        val pendingIntent = PendingIntent.getBroadcast(
            context,
            id,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = Notification.Builder(context, CapabilityContract.NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_dsh)
            .setContentTitle(title)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .setOnlyAlertOnce(false)
            .setGroup(CapabilityContract.NOTIFICATION_GROUP)
        if (body != null) builder.setContentText(body)
        if (category != null) builder.setCategory(category)
        if (key != null) {
            manager.notify(key, id, builder.build())
        } else {
            manager.notify(id, builder.build())
        }
        return JSONObject().put("posted", true).put("notificationId", id)
    }

    fun cancel(params: JSONObject?): JSONObject {
        val manager = manager ?: return JSONObject().put("cancelled", false)
        val key = optionalString(params, "key", 128)
        val id = params?.optInt("notificationId", -1) ?: -1
        return when {
            key != null -> {
                manager.cancel(key, notificationId(key))
                JSONObject().put("cancelled", true)
            }
            id > 0 -> {
                manager.cancel(id)
                JSONObject().put("cancelled", true)
            }
            else -> JSONObject().put("cancelled", false)
        }
    }

    private fun notificationsAllowed(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun readTitle(params: JSONObject?): String {
        val title = params?.optString("title")?.trim().orEmpty()
        if (title.isEmpty()) throw invalidParams("notifications.post requires a title")
        if (title.length > CapabilityContract.MAX_TITLE_CHARS) {
            throw invalidParams("title is too long")
        }
        return title
    }

    private fun readBody(params: JSONObject?): String? {
        val body = params?.optString("body")?.trim().orEmpty()
        if (body.isEmpty()) return null
        if (body.length > CapabilityContract.MAX_BODY_CHARS) throw invalidParams("body is too long")
        return body
    }

    private fun normalizeCategory(raw: String?): String? = when (raw) {
        null -> null
        "agent-turn", "session-complete", "custom" -> Notification.CATEGORY_STATUS
        "approval", "approval-wait" -> Notification.CATEGORY_REMINDER
        "info" -> Notification.CATEGORY_MESSAGE
        else -> null
    }

    private fun notificationId(key: String?): Int {
        val value = (key ?: "dsh").hashCode() and 0x7fffffff
        return if (value == 0) 1 else value
    }

    private fun optionalString(params: JSONObject?, name: String, max: Int): String? {
        val value = params?.opt(name)
        if (value !is String) return null
        val trimmed = value.trim()
        if (trimmed.isEmpty() || trimmed.length > max) return null
        return trimmed
    }
}

/** Best-effort foreground detection without ActivityLifecycleCallbacks state. */
internal object AppVisibility {
    fun isBackground(context: Context): Boolean {
        val manager = context.getSystemService(ActivityManager::class.java) ?: return false
        return try {
            val info = ActivityManager.RunningAppProcessInfo()
            ActivityManager.getMyMemoryState(info)
            info.importance != ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND &&
                info.importance != ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
        } catch (error: RuntimeException) {
            false
        }
    }
}
