package dev.dshinstant.app.shell

import android.app.Activity
import android.os.Bundle
import android.widget.TextView
import dev.dshinstant.app.R

/**
 * Shell entry point.
 *
 * Task 01 ships the scaffold only: a single activity proves the module builds and
 * launches. The WebView shell, the one-time IPC credential handshake and runtime
 * supervision arrive with tasks 02/03 (see docs/architecture.md, decisions D1/D7).
 */
class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(
            TextView(this).apply {
                setText(R.string.scaffold_placeholder)
                textSize = 16f
                setPadding(72, 72, 72, 72)
            },
        )
    }
}
