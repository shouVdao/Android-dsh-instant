package dev.dshinstant.app.runtime

/**
 * Bounded, redacting log ring for the host process (task 04 §2.3).
 *
 * The ring keeps the newest [capacity] lines and numbers every line with a
 * monotonic [Entry.seq] so the loading page can show a stable tail. Redaction is
 * deliberately narrow: only credentials are masked, everything else — including
 * `127.0.0.1:41234`, `status=200 ok=1 err=0` and ISO timestamps — must reach the
 * developer unchanged, because that is the evidence a failed start is diagnosed
 * with.
 *
 * @property knownSecrets values injected by the shell (for example paths or
 * one-shot credentials) that must never appear verbatim; values shorter than
 * [MIN_SECRET_LENGTH] are ignored so ordinary words are not mangled.
 * @property capacity maximum number of retained lines.
 */
internal class LogRedactor(
    knownSecrets: List<String> = emptyList(),
    private val capacity: Int = DEFAULT_CAPACITY,
) {
    /** One retained line. */
    data class Entry(val seq: Long, val line: String)

    /** Secrets worth masking: long enough to be credentials, unique to avoid a quadratic scan. */
    private val secrets: MutableList<String> = knownSecrets
        .filter { it.length >= MIN_SECRET_LENGTH }
        .distinct()
        .sortedByDescending { it.length }
        .toMutableList()

    /** Register a newly generated runtime secret so late log lines can never leak it. */
    @Synchronized
    fun addSecret(secret: String) {
        if (secret.length < MIN_SECRET_LENGTH) return
        if (secret in secrets) return
        secrets.add(secret)
        secrets.sortByDescending { it.length }
        while (secrets.size > MAX_DYNAMIC_SECRETS) {
            secrets.removeAt(secrets.lastIndex)
        }
    }

    /** Newest-last ring; `ArrayDeque.removeFirst()` drops the oldest line once over capacity. */
    private val lines = ArrayDeque<Entry>(capacity.coerceAtMost(64))

    /** Sequence number of the next line; never reused, never reset by [clear]. */
    private var nextSeq = 1L

    /**
     * Optional tee that receives every retained line after redaction.
     *
     * The shell points this at logcat so a device start can be watched from `adb` without
     * a debugger attached; unit tests leave it null and this class stays plain JVM.
     */
    @Volatile
    var mirror: ((String) -> Unit)? = null

    /** Append one already-complete line, returning the retained (redacted, truncated) record. */
    @Synchronized
    fun append(line: String): Entry {
        val entry = Entry(nextSeq, normalize(line))
        nextSeq += 1L
        lines.addLast(entry)
        while (lines.size > capacity) lines.removeFirst()
        val tee = mirror
        if (tee != null) runCatching { tee(entry.line) }
        return entry
    }

    /** Every retained line, oldest first. */
    @Synchronized
    fun snapshot(): List<Entry> = lines.toList()

    /** Number of retained lines. */
    @Synchronized
    fun size(): Int = lines.size

    /** Drop retained lines without resetting the sequence counter. */
    @Synchronized
    fun clear() {
        lines.clear()
    }

    /**
     * Redact credentials and bound the line length.
     * @param line raw text, possibly containing newlines from a chunked read.
     */
    fun normalize(line: String): String {
        var text = line.replace("\r", "")
        for (secret in secrets) {
            if (text.contains(secret)) text = text.replace(secret, MASK)
        }
        for ((pattern, replacement) in RULES) {
            text = pattern.replace(text, replacement)
        }
        if (text.length > MAX_LINE_CHARS) {
            text = text.take(MAX_LINE_CHARS) + "…(+${text.length - MAX_LINE_CHARS} chars)"
        }
        return text
    }

    /** Mutable state guard: the ring is written by the stdout and stderr readers plus the IPC loop. */
    private companion object {
        /** Lines retained by default, as required by task 04 §2.3. */
        const val DEFAULT_CAPACITY = 2000

        /** Lines longer than this are truncated so one chatty log line cannot exhaust the ring. */
        const val MAX_LINE_CHARS = 2048

        /** Shorter injected values are too likely to be ordinary words to mask globally. */
        const val MIN_SECRET_LENGTH = 8

        /** Maximum number of dynamic secrets retained for redaction across restarts. */
        const val MAX_DYNAMIC_SECRETS = 32

        /** Replacement for every masked credential. */
        const val MASK = "<redacted>"

        /**
         * Ordered redaction rules.
         *
         * Every rule keeps its label and masks only the credential value, so the
         * log still says *what* happened (`Authorization: Bearer <redacted>`).
         */
        val RULES: List<Pair<Regex, String>> = listOf(
            Regex("""(?i)(authorization\s*:\s*bearer\s+)([^\s,;]+)""") to "$1" + MASK,
            Regex("""(?i)((?:proxy-)?authorization\s*:\s*)(?!bearer\b)([^\s,;]+)""") to "$1" + MASK,
            Regex("""(?i)((?:set-)?cookie\s*:\s*)([^\r\n]+)""") to "$1" + MASK,
            Regex("""(?i)(dsh-android-session=)([^\s;,"']+)""") to "$1" + MASK,
            // Only values of at least 8 characters are treated as credentials; `token=0` stays readable.
            Regex("""(?i)([?&;](?:token|access_token|refresh_token|id_token|cookie|password|secret)=)([^&\s"'#]{8,})""") to "$1" + MASK,
            Regex("""(?i)(x-api-key\s*:\s*)([^\s,;]+)""") to "$1" + MASK,
            Regex("""\bsk-[A-Za-z0-9_-]{8,}""") to MASK,
            Regex("""(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}""") to "Bearer " + MASK,
        )
    }
}
