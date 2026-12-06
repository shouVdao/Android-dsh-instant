package dev.dshinstant.app.capability

import android.content.Context
import android.net.LocalSocket
import android.os.Process
import android.util.Log
import dev.dshinstant.app.security.HostAuthHandshake
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * App-private capability channel server.
 *
 * Binds a Unix domain socket inside the app sandbox (0700 directory, 0600
 * socket, same-UID peers only) and speaks the JSONL contract from
 * [CapabilityProtocol]. Long-running methods run on a small worker pool so a
 * blocking QR scan or SAF pick cannot stall other requests.
 */
internal class CapabilityServer(
    private val context: Context,
    private val host: CapabilityHost,
) {
    private val clients = CopyOnWriteArrayList<ClientConnection>()
    private val cancelled = ConcurrentHashMap.newKeySet<Int>()
    private val workers: ExecutorService = Executors.newFixedThreadPool(4) { runnable ->
        Thread(runnable, "dsh-capability-worker").apply { isDaemon = true }
    }

    @Volatile
    private var running = false
    private var acceptThread: Thread? = null
    private var privateServer: HostAuthHandshake.PrivateUnixServer? = null

    fun start() {
        if (running) return
        privateServer = HostAuthHandshake.bindPrivateUnixSocket(
            CapabilityContract.socketDir(context),
            CapabilityContract.SOCKET_FILE,
        )
        running = true
        acceptThread = Thread({ acceptLoop() }, "dsh-capability-accept").apply {
            isDaemon = true
            start()
        }
    }

    fun stop() {
        running = false
        for (client in clients) client.close()
        clients.clear()
        try {
            privateServer?.close()
        } catch (error: IOException) {
            Log.w(TAG, "capability socket close failed: ${error.javaClass.simpleName}")
        }
        privateServer = null
        acceptThread?.interrupt()
        acceptThread = null
        workers.shutdownNow()
    }

    fun publish(event: String, payload: JSONObject?) {
        val line = CapabilityProtocol.event(event, payload)
        for (client in clients) client.send(line)
    }

    private fun acceptLoop() {
        val server = privateServer ?: return
        while (running) {
            val socket = try {
                server.acceptVerified(Process.myUid())
            } catch (error: IOException) {
                if (running) Log.w(TAG, "capability accept failed: ${error.javaClass.simpleName}")
                continue
            } catch (error: SecurityException) {
                // A different UID tried to connect; drop it without details.
                continue
            }
            val client = ClientConnection(socket)
            clients.add(client)
            Thread({ client.run() }, "dsh-capability-client").apply {
                isDaemon = true
                start()
            }
        }
    }

    private inner class ClientConnection(private val socket: LocalSocket) {
        private val output: OutputStream = BufferedOutputStream(socket.outputStream)
        private val writeLock = Any()

        fun send(line: String) {
            synchronized(writeLock) {
                try {
                    output.write(line.toByteArray(Charsets.UTF_8))
                    output.write('\n'.code)
                    output.flush()
                } catch (error: IOException) {
                    close()
                }
            }
        }

        fun close() {
            clients.remove(this)
            try {
                socket.close()
            } catch (ignored: IOException) {
                // Already closed.
            }
        }

        fun run() {
            val reader = BufferedReader(InputStreamReader(BufferedInputStream(socket.inputStream), Charsets.UTF_8))
            try {
                while (running) {
                    val line = reader.readLine() ?: break
                    when (val parsed = CapabilityProtocol.parse(line)) {
                        is CapabilityParse.Failure ->
                            send(CapabilityProtocol.error(null, parsed.code, parsed.message))
                        is CapabilityParse.Ok -> when (val frame = parsed.frame) {
                            is CapabilityFrame.Cancel -> {
                                cancelled.add(frame.id)
                                CapabilityRuntime.uiBridgeOrNull()?.cancel(frame.id)
                            }
                            is CapabilityFrame.Request -> dispatch(frame)
                        }
                    }
                }
            } catch (error: IOException) {
                // Peer went away; nothing to report.
            } finally {
                close()
            }
        }

        private fun dispatch(frame: CapabilityFrame.Request) {
            workers.execute {
                if (cancelled.contains(frame.id)) return@execute
                val line = try {
                    CapabilityProtocol.response(
                        frame.id,
                        host.dispatch(frame.method, frame.params, requestId = frame.id),
                    )
                } catch (error: CapabilityException) {
                    CapabilityProtocol.error(frame.id, error.code, error.message, error.retryable)
                } catch (error: Exception) {
                    // Never log payloads: method names and exception text only.
                    Log.e(TAG, "capability method failed: ${frame.method}", error)
                    CapabilityProtocol.error(
                        frame.id,
                        CapabilityContract.ERROR_UNAVAILABLE,
                        "capability request failed",
                        true,
                    )
                }
                if (cancelled.remove(frame.id)) return@execute
                send(line)
            }
        }
    }

    private companion object {
        const val TAG = "DshCapability"
    }
}
