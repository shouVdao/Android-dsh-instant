package dev.dshinstant.app.ui

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import dev.dshinstant.app.R

/**
 * The whole native chrome above the WebView: one 40dp row with a status dot, the host
 * name and two text actions. It is deliberately thin — the product's own sidebar toggle
 * and composer must keep the top-left and bottom of the viewport.
 */
class HostBarView(context: Context) : LinearLayout(context) {
    interface Listener {
        fun onReload()
        fun onHosts()
    }

    private val dot = View(context)
    private val label = TextView(context)
    private val reloadAction: TextView
    private val hostsAction: TextView
    private var listener: Listener? = null

    init {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(12), 0, dp(4), 0)

        dot.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor("#9AA0A6"))
        }
        addView(dot, LayoutParams(dp(8), dp(8)))

        label.apply {
            textSize = 13f
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
            setPadding(dp(8), 0, dp(8), 0)
        }
        addView(label, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))

        reloadAction = action(R.string.host_bar_reload) { listener?.onReload() }
        hostsAction = action(R.string.host_bar_hosts) { listener?.onHosts() }
        addView(reloadAction)
        addView(hostsAction)

        val night = (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        applyNightMode(night)
    }

    fun applyNightMode(dark: Boolean) {
        setBackgroundColor(Color.parseColor(if (dark) "#1B1E24" else "#F2F3F5"))
        label.setTextColor(Color.parseColor(if (dark) "#E6EDF3" else "#1F2328"))
        val actionColor = Color.parseColor(if (dark) "#8AB4F8" else "#0B57D0")
        reloadAction.setTextColor(actionColor)
        hostsAction.setTextColor(actionColor)
    }

    fun setListener(listener: Listener) {
        this.listener = listener
    }

    fun render(hostName: String?, online: Boolean) {
        val name = hostName ?: context.getString(R.string.host_bar_none)
        label.text = if (online) name else name + " · " + context.getString(R.string.host_bar_offline)
        val color = when {
            hostName == null -> "#9AA0A6"
            !online -> "#D93025"
            else -> "#1E8E3E"
        }
        (dot.background as GradientDrawable).setColor(Color.parseColor(color))
    }

    private fun action(textRes: Int, onClick: () -> Unit): TextView = TextView(context).apply {
        text = context.getString(textRes)
        textSize = 13f
        gravity = Gravity.CENTER
        setPadding(dp(10), dp(6), dp(10), dp(6))
        setBackgroundResource(drawableSelectable())
        setOnClickListener { onClick() }
    }

    private fun drawableSelectable(): Int = android.R.drawable.list_selector_background

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density + 0.5f).toInt()
}
