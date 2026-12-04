package dev.dshinstant.app.shell

import org.json.JSONObject

/**
 * Read-only peek at whether the page currently owns the screen with a drawer, modal
 * or menu — plus the only DOM write the shell ever performs: clicking the product's own
 * `[data-sidebar-toggle]` control, exactly as a finger would, to close the drawer.
 *
 * Selectors come from the product's source, not from guesses:
 *  * `data-shortcut-modal="sidebar"` — `packages/client/ui-sidebar/src/client/SidebarRoot.tsx:284`
 *  * `[role="dialog"][aria-modal="true"]` / `[data-menu-popup]` — `packages/client/ui-primitives/src/client/useModalLayer.ts:8-11`
 *  * `data-sidebar-toggle` — the drawer's own toggle button (`SidebarRoot.tsx:259`).
 *
 * Nothing is installed into the page and nothing is intercepted: dialogs and menus close
 * themselves through the product's `useModalLayer` Escape listener, which is why the
 * shell only needs to dispatch a native Escape key event.
 */
object OverlayProbe {
    val PROBE: String = """
(function () {
  function visible(el) {
    if (!el || el.getClientRects().length === 0) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return false;
    var style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  }
  var drawer = document.querySelector('[data-shortcut-modal="sidebar"]');
  var drawerOpen = drawer !== null && visible(drawer) && drawer.getBoundingClientRect().width > 120;
  var layers = document.querySelectorAll('[role="dialog"][aria-modal="true"], [data-menu-popup]');
  var modalOpen = false;
  for (var i = 0; i < layers.length; i += 1) {
    if (layers[i] !== drawer && visible(layers[i])) { modalOpen = true; break; }
  }
  return JSON.stringify({ drawer: drawerOpen, modal: modalOpen, overlay: drawerOpen || modalOpen });
})()
""".trimIndent()

    /** The product's own toggle control; a plain click is the same input a finger delivers. */
    val CLOSE_DRAWER: String = """
(function () {
  var toggle = document.querySelector('[data-sidebar-toggle]');
  if (toggle === null) return false;
  toggle.click();
  return true;
})()
""".trimIndent()

    data class State(val drawerOpen: Boolean, val modalOpen: Boolean) {
        val overlayOpen: Boolean get() = drawerOpen || modalOpen
    }

    /**
     * `evaluateJavascript` returns a JSON-encoded string (quotes and escaped inner JSON);
     * `null`/`"null"` means the page was not ready.
     */
    fun parse(rawResult: String?): State {
        val decoded = decodeJsonString(rawResult) ?: return State(false, false)
        val json = try {
            JSONObject(decoded)
        } catch (_: Exception) {
            return State(false, false)
        }
        return State(json.optBoolean("drawer", false), json.optBoolean("modal", false))
    }

    private fun decodeJsonString(raw: String?): String? {
        if (raw == null) return null
        val text = raw.trim()
        if (text.isEmpty() || text == "null") return null
        if (!text.startsWith("\"")) return text
        return try {
            JSONObject("{\"v\":$text}").optString("v", "")
        } catch (_: Exception) {
            null
        }
    }
}
