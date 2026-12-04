package dev.dshinstant.app.hosts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HostControllerTest {
    private class MemoryStore(var text: String? = null) : HostController.Store {
        var corruptCopy: String? = null
        var writes = 0

        override fun read(): String? = text

        override fun write(text: String) {
            this.text = text
            writes += 1
        }

        override fun keepCorruptCopy(text: String) {
            corruptCopy = text
        }
    }

    private class MemorySelection(var id: String? = null) : HostController.Selection {
        override fun get(): String? = id
        override fun put(id: String?) {
            this.id = id
        }
    }

    private var now = 1_766_000_000_000L

    private fun controller(
        store: MemoryStore = MemoryStore(),
        selection: MemorySelection = MemorySelection(),
    ): HostController = HostController(store, selection, clock = { now })

    @Test
    fun addDirectPersistsTheCanonicalOriginOnly() {
        val store = MemoryStore()
        val controller = controller(store)
        controller.load()

        val result = controller.addDirect("10.33.62.36:3080/?token=supersecret")
        assertTrue(result is HostController.Add.Added)
        val added = result as HostController.Add.Added
        assertEquals("http://10.33.62.36:3080", added.entry.origin)
        assertEquals("http://10.33.62.36:3080/?token=supersecret", added.oneShotLoginUrl)

        val persisted = store.text.orEmpty()
        assertFalse("token must never be persisted", persisted.contains("supersecret"))
        assertTrue(persisted.contains("http://10.33.62.36:3080"))
        assertEquals(1, HostRegistryCodec.parse(persisted).hosts.size)
    }

    @Test
    fun addingTheSameOriginSelectsTheExistingHost() {
        val controller = controller()
        controller.load()
        val first = controller.addDirect("http://10.33.62.36:3080") as HostController.Add.Added
        val second = controller.addDirect("10.33.62.36:3080/some/path") as HostController.Add.Added
        assertEquals(first.entry.id, second.entry.id)
        assertEquals(1, controller.hosts().size)
    }

    @Test
    fun rejectedInputNeverTouchesStorage() {
        val store = MemoryStore()
        val controller = controller(store)
        controller.load()
        val result = controller.addDirect("127.0.0.1:3080")
        assertTrue(result is HostController.Add.Rejected)
        assertNull(store.text)
        assertTrue(controller.hosts().isEmpty())
    }

    @Test
    fun selectionRoundTripsAndRemovalFallsBackToTheNextHost() {
        val selection = MemorySelection()
        val controller = controller(selection = selection)
        controller.load()
        val a = controller.addDirect("10.0.0.2:3080") as HostController.Add.Added
        val b = controller.addDirect("10.0.0.3:3080") as HostController.Add.Added
        assertEquals(b.entry.id, selection.id)

        assertTrue(controller.select(a.entry.id))
        assertEquals(a.entry.id, selection.id)

        assertTrue(controller.remove(a.entry.id))
        assertEquals(b.entry.id, selection.id)
        assertEquals(b.entry.id, controller.selected()?.id)
    }

    @Test
    fun corruptDocumentKeepsACopyAndStartsEmpty() {
        val store = MemoryStore("{ this is not json")
        val controller = controller(store)
        val load = controller.load()
        assertTrue(load is HostController.Load.Recovered)
        assertEquals("{ this is not json", store.corruptCopy)
        assertTrue(controller.hosts().isEmpty())
    }

    @Test
    fun storedSelectionThatNoLongerExistsFallsBackToTheFirstHost() {
        val store = MemoryStore()
        val first = controller(store)
        first.load()
        first.addDirect("10.0.0.2:3080")
        first.addDirect("10.0.0.3:3080")

        val stale = MemorySelection("gone-away")
        val reloaded = controller(store, stale).load()
        assertTrue(reloaded is HostController.Load.Ready)
        val hosts = (reloaded as HostController.Load.Ready).hosts
        assertEquals(2, hosts.size)
        assertEquals(hosts.first().id, stale.id)
    }

    @Test
    fun lastUsedAtIsIsoAndUpdatedOnSelect() {
        val store = MemoryStore()
        val controller = controller(store)
        controller.load()
        val added = controller.addDirect("10.0.0.2:3080") as HostController.Add.Added
        val before = (controller.selected() as HostEntry.Direct).lastUsedAt
        now += 60_000
        controller.select(added.entry.id)
        val after = (controller.selected() as HostEntry.Direct).lastUsedAt
        assertEquals(1_766_000_000_000L, java.time.Instant.parse(before).toEpochMilli())
        assertEquals(1_766_000_060_000L, java.time.Instant.parse(after).toEpochMilli())
    }
}
