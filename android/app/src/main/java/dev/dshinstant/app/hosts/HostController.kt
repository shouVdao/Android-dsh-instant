package dev.dshinstant.app.hosts

import java.time.Instant
import java.util.UUID

/**
 * Owns the persisted host list and the selected host.
 *
 * All JSON text goes through [HostRegistryCodec]; this class only decides *when* to
 * persist. Storage is injected so the unit tests run without Android.
 */
class HostController(
    private val store: Store,
    private val selection: Selection,
    private val clock: () -> Long = System::currentTimeMillis,
    private val newId: () -> String = { UUID.randomUUID().toString() },
) {
    /** Append-only file access; `write` must be atomic (see `FilesHostStore`). */
    interface Store {
        fun read(): String?
        fun write(text: String)

        /** Preserve an unreadable document instead of silently overwriting it. */
        fun keepCorruptCopy(text: String)
    }

    /** The selected host id, kept outside `hosts.json` because it changes on every tap. */
    interface Selection {
        fun get(): String?
        fun put(id: String?)
    }

    sealed interface Load {
        data class Ready(val hosts: List<HostEntry>, val selectedId: String?) : Load
        data class Recovered(val reason: String, val hosts: List<HostEntry>, val selectedId: String?) : Load
    }

    sealed interface Add {
        data class Added(val entry: HostEntry.Direct, val oneShotLoginUrl: String?) : Add
        data class Rejected(val reason: String) : Add
    }

    private var registry = HostRegistry()
    private var selectedId: String? = null

    fun hosts(): List<HostEntry> = registry.hosts

    fun selected(): HostEntry? = selectedId?.let { id -> registry.hosts.firstOrNull { it.id == id } }

    fun load(): Load {
        val text = store.read()
        if (text.isNullOrBlank()) {
            registry = HostRegistry()
            selectedId = null
            return Load.Ready(emptyList(), null)
        }
        val parsed = try {
            HostRegistryCodec.parse(text)
        } catch (error: HostRegistryException) {
            store.keepCorruptCopy(text)
            registry = HostRegistry()
            selectedId = null
            return Load.Recovered(error.message ?: "hosts.json is unreadable", emptyList(), null)
        }
        registry = parsed
        val wanted = selection.get()
        selectedId = registry.hosts.firstOrNull { it.id == wanted }?.id
            ?: registry.hosts.firstOrNull()?.id
        selection.put(selectedId)
        return Load.Ready(registry.hosts, selectedId)
    }

    /** Adds a direct host, or selects it when the same origin is already stored. */
    fun addDirect(rawUrl: String, nameOverride: String? = null): Add {
        return when (val parsed = HostUrlParser.parse(rawUrl)) {
            is HostParseResult.Rejected -> Add.Rejected(parsed.reason)
            is HostParseResult.Ok -> {
                val existing = registry.hosts.firstOrNull { it is HostEntry.Direct && it.origin == parsed.origin }
                if (existing is HostEntry.Direct) {
                    select(existing.id)
                    return Add.Added(existing, parsed.oneShotLoginUrl)
                }
                if (registry.hosts.size >= HostRegistryCodec.MAX_HOSTS) {
                    return Add.Rejected("At most ${HostRegistryCodec.MAX_HOSTS} hosts can be stored")
                }
                val entry = HostEntry.Direct(
                    id = uniqueId(parsed.origin),
                    name = (nameOverride?.trim()?.takeIf { it.isNotEmpty() } ?: parsed.suggestedName)
                        .take(HostUrlParser.MAX_NAME_LENGTH),
                    origin = parsed.origin,
                    lastUsedAt = nowIso(),
                )
                persist(registry.copy(hosts = registry.hosts + entry))
                select(entry.id)
                Add.Added(entry, parsed.oneShotLoginUrl)
            }
        }
    }

    fun select(id: String): Boolean {
        if (registry.hosts.none { it.id == id }) return false
        val touched = registry.hosts.map { host ->
            if (host.id == id) host.withLastUsedAt(nowIso()) else host
        }
        persist(registry.copy(hosts = touched))
        selectedId = id
        selection.put(id)
        return true
    }

    /** Forget the selection without touching the stored hosts. */
    fun clearSelection() {
        selectedId = null
        selection.put(null)
    }

    fun remove(id: String): Boolean {
        if (registry.hosts.none { it.id == id }) return false
        val remaining = registry.hosts.filterNot { it.id == id }
        persist(registry.copy(hosts = remaining))
        if (selectedId == id) {
            selectedId = remaining.firstOrNull()?.id
            selection.put(selectedId)
        }
        return true
    }

    private fun persist(next: HostRegistry) {
        val document = next.copy(updatedAt = nowIso())
        store.write(HostRegistryCodec.render(document))
        registry = document
    }

    private fun nowIso(): String = Instant.ofEpochMilli(clock()).toString()

    private fun uniqueId(origin: String): String {
        val base = HostUrlParser.seedId(origin)
        if (registry.hosts.none { it.id == base }) return base
        var suffix = 2
        while (true) {
            val candidate = "${base.take(28)}-$suffix"
            if (registry.hosts.none { it.id == candidate }) return candidate
            suffix += 1
        }
    }

    private fun HostEntry.withLastUsedAt(value: String): HostEntry = when (this) {
        is HostEntry.Local -> copy(lastUsedAt = value)
        is HostEntry.Direct -> copy(lastUsedAt = value)
    }

    /** Reserved loopback slot of the on-device engine (task 01); not a storable direct host. */
    companion object {
        const val LOCAL_ENGINE_ID: String = "local-engine"
        const val LOCAL_ENGINE_ORIGIN: String = "http://127.0.0.1:3080"
    }
}
