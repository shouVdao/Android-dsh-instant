package dev.dshinstant.app.hosts

/**
 * Boundary for the host registry store (task 02).
 *
 * The persisted format is `hosts.schema.json`; the Kotlin side must reject the same
 * documents the TypeScript `parseHostRegistry` rejects (illegal loopbackIp, inline
 * token/cookie material, duplicate ids).
 */
object HostStoreContract {
    /** Schema version persisted in `docs/hosts.schema.json` documents. */
    const val SCHEMA_VERSION: Int = 1
}
