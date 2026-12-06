package dev.dshinstant.app.capability

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import dev.dshinstant.app.shell.MainActivity
import org.json.JSONObject
import java.time.Instant

/**
 * PendingIntent target for agent notifications. Publishes `notification.clicked`
 * to the host connection (when one exists) and opens the app at the session.
 * Never logs the notification title/body or the session id.
 */
class NotificationClickReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_NOTIFICATION_CLICK) return
        val notificationId = intent.getIntExtra(CapabilityContract.EXTRA_NOTIFICATION_ID, -1)
        if (notificationId <= 0) return
        CapabilityRuntime.ensureStarted(context)
        val click = JSONObject()
            .put("notificationId", notificationId)
            .put("clickedAt", Instant.now().toString())
        intent.getStringExtra(CapabilityContract.EXTRA_NOTIFICATION_KEY)?.let {
            click.put("key", it)
        }
        intent.getStringExtra(CapabilityContract.EXTRA_SESSION_ID)?.let {
            click.put("sessionId", it)
        }
        intent.getStringExtra(CapabilityContract.EXTRA_CATEGORY)?.let {
            click.put("category", it)
        }
        CapabilityRuntime.publishNotificationClick(click)

        val open = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            putExtra(CapabilityContract.EXTRA_NOTIFICATION_ID, notificationId)
            intent.getStringExtra(CapabilityContract.EXTRA_SESSION_ID)?.let {
                putExtra(CapabilityContract.EXTRA_SESSION_ID, it)
            }
        }
        try {
            context.startActivity(open)
        } catch (error: RuntimeException) {
            // The app may be in a state where no activity can start; the click
            // event above is still delivered to a live host connection.
        }
    }

    companion object {
        const val ACTION_NOTIFICATION_CLICK = "dev.dshinstant.app.NOTIFICATION_CLICK"
    }
}
