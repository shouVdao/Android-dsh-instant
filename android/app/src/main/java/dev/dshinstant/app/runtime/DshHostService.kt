package dev.dshinstant.app.runtime

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.LocalSocket
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.RemoteException
import android.util.Log
import android.widget.Toast
import dev.dshinstant.app.R
import dev.dshinstant.app.security.HostAuthHandshake
import dev.dshinstant.app.shell.MainActivity
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Foreground service that owns the bundled host runtime (task 04 §2.3–§2.4).
 *
 * Why a separate process: the WebView renderer is reclaimed and killed routinely,
 * and a Node crash must not take the UI down with it (and vice versa). The
 * `android:process=":host"` declaration in the manifest puts this service, the
 * Node process it spawns and the private socket in one process, while the
 * WebView keeps the default process.
 *
 * The service is the only writer of `runtime/current` and the only owner of the
 * Node PID, so install, upgrade and stop are serialized on one work thread. All
 * state is published through [RuntimeState] and mirrored to the UI process over
 * a [Messenger].
 */
class DshHostService : Service() {
    /** Resolved paths, created in [onCreate]. */
    private lateinit var paths: RuntimePaths

    /** Bounded ring of host output, published to the loading page on demand. */
    private lateinit var logs: LogRedactor

    /** Install/upgrade logic; may only be called from [work]. */
    private lateinit var installer: RuntimeInstaller

    /** Host process factory; may only be called from [work]. */
    private lateinit var hostRunner: DshProcess

    /** Bundled Android profile (`$DSH_HOME/profiles/android` or `android-client`); safe-mode recovery owner. */
    @Volatile
    private var activeProfileName: String = AndroidProfile.PROFILE_NAME

    private lateinit var profile: AndroidProfile

    /** Single thread that owns install, launch and stop. */
    private val work: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "dsh-runtime").apply { isDaemon = true }
    }

    /** Watchdog for a handshake that never completes. */
    private val watchdog: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "dsh-runtime-watchdog").apply { isDaemon = true }
    }

    /** Reads the host's frames; kept separate so a blocked `readLine` cannot stall [work]. */
    private val reader: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "dsh-ipc").apply { isDaemon = true }
    }

    /** Guards [subscribers] and [currentState] mutations. */
    private val stateLock = Any()

    /** UI processes currently mirroring state. */
    private val subscribers = ArrayList<Messenger>()

    /** Latest published state, the value a fresh subscriber receives immediately. */
    @Volatile
    private var currentState: RuntimeState = RuntimeState.NotInstalled

    /** Live Node process, null before a start and after a stop. */
    @Volatile
    private var nodeProcess: Process? = null

    /** Server side of the private 0600 filesystem Unix socket, closed on stop to unblock `accept`. */
    @Volatile
    private var socketServer: HostAuthHandshake.PrivateUnixServer? = null

    /** Accepted socket to the host, used for credential handoff and `shutdown`. */
    @Volatile
    private var socketClient: LocalSocket? = null

    /** True while a stop or restart is in flight, so a deliberate exit is not reported as a crash. */
    @Volatile
    private var stopping = false

    /** Active single-use auth handshake state machine for the current host boot. */
    @Volatile
    private var authHandshake: HostAuthHandshake.StateMachine? = null

    /** Settled loopback session (host, port, wipeable credential) for the current host boot. */
    @Volatile
    private var activeSession: HostAuthHandshake.ReadySession? = null

    /** Counts down when the host answers `shutdown-complete`. */
    @Volatile
    private var shutdownLatch: CountDownLatch? = null

    /** Set once the notification-permission hint has been shown, so it does not repeat. */
    private var notificationHintShown = false

    /** PID the host announced in its `starting` frame; the only trusted source of it. */
    @Volatile
    private var hostPid: Int? = null

    /** Pending handshake watchdog, cancelled once `ready` arrives. */
    @Volatile
    private var watchdogTask: ScheduledFuture<*>? = null

    /** Set once a foreground notification was posted, so [onDestroy] can retract it. */
    @Volatile
    private var foreground = false

    /** Handler on the main thread: only Messenger plumbing runs there, never install or process work. */
    private val handler = Handler(Looper.getMainLooper(), Handler.Callback { message ->
        onClientMessage(message)
        true
    })

    /** Binder returned to the UI process. */
    private val messenger = Messenger(handler)

    override fun onCreate() {
        super.onCreate()
        paths = RuntimePaths(filesDir)
        logs = LogRedactor()
        logs.mirror = { line -> Log.i(TAG, line) }
        installer = RuntimeInstaller(
            paths = paths,
            expectedAbi = packagedAbi(),
            openAsset = { name -> assets.open(name) },
        )
        hostRunner = DshProcess(paths, File(applicationInfo.nativeLibraryDir), logs)
        createNotificationChannel()
        profile = AndroidProfile(paths.home)
        // First launch creates the profile; later launches only fill in missing files so user
        // edits survive. A broken filesystem must be visible, never silently reset.
        val profileFailure = try {
            profile.ensureInitialized()
            null
        } catch (exception: IOException) {
            logs.append("[profile] init failed: ${exception.message}")
            RuntimeState.Failed(FailureCode.PROFILE_INIT_FAILED, exception.message ?: "profile init failed")
        }
        currentState = profileFailure ?: readInstalledState()
    }

    override fun onBind(intent: Intent?): IBinder = messenger.binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        logs.append("[service] action ${intent?.action ?: "none"}")
        when (intent?.action) {
            RuntimeContract.ACTION_STOP -> {
                requestStop()
                return START_NOT_STICKY
            }

            RuntimeContract.ACTION_RESTART -> {
                updateRequestedProfile(intent.getStringExtra(RuntimeContract.EXTRA_PROFILE))
                promoteToForeground()
                requestRestart()
                return START_NOT_STICKY
            }

            RuntimeContract.ACTION_RESET -> {
                requestReset()
                return START_NOT_STICKY
            }

            else -> Unit
        }
        updateRequestedProfile(intent?.getStringExtra(RuntimeContract.EXTRA_PROFILE))
        promoteToForeground()
        requestStart()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopping = true
        wipeAuthMaterial()
        closeQuietly(socketServer)
        socketServer = null
        nodeProcess?.let { process ->
            if (process.isAlive) hostRunner.terminate(process, hostPid, DESTROY_GRACE_MS)
        }
        nodeProcess = null
        watchdogTask?.cancel(false)
        watchdog.shutdownNow()
        reader.shutdownNow()
        work.shutdownNow()
        super.onDestroy()
    }

    // ---------------------------------------------------------------- messaging

    /** Handle one message from the UI process. */
    private fun onClientMessage(message: Message) {
        when (message.what) {
            RuntimeContract.MSG_CONNECT -> message.replyTo?.let { target ->
                addSubscriber(target)
                send(target, RuntimeContract.MSG_STATE, RuntimeStateCodec.encode(currentState))
                activeSession?.let { session -> sendAuthSession(target, session) }
                send(target, RuntimeContract.MSG_LOG_TAIL, encodeLogTail(message.data.getInt("limit", DEFAULT_LOG_TAIL)), RuntimeContract.EXTRA_LOGS)
            }

            RuntimeContract.MSG_DISCONNECT -> message.replyTo?.let { removeSubscriber(it) }
            RuntimeContract.MSG_START -> {
                updateRequestedProfile(message.data.getString(RuntimeContract.EXTRA_PROFILE))
                promoteToForeground()
                requestStart()
            }

            RuntimeContract.MSG_STOP -> requestStop()
            RuntimeContract.MSG_RESTART -> {
                updateRequestedProfile(message.data.getString(RuntimeContract.EXTRA_PROFILE))
                promoteToForeground()
                requestRestart()
            }
            RuntimeContract.MSG_RESET -> requestReset()
            RuntimeContract.MSG_RECOVER_PROFILE -> requestRecoverProfile()
            RuntimeContract.MSG_LOGS -> message.replyTo?.let { target ->
                send(target, RuntimeContract.MSG_LOG_TAIL, encodeLogTail(message.data.getInt("limit", DEFAULT_LOG_TAIL)), RuntimeContract.EXTRA_LOGS)
            }

            else -> Unit
        }
    }

    /** Register a mirroring client and answer with the current state. */
    private fun addSubscriber(target: Messenger) {
        synchronized(stateLock) {
            if (subscribers.none { it.binder == target.binder }) subscribers.add(target)
        }
    }

    /** Drop a client that unbound or died. */
    private fun removeSubscriber(target: Messenger) {
        synchronized(stateLock) {
            subscribers.removeAll { it.binder == target.binder }
        }
    }

    /** Send one `Messenger` message, dropping the subscriber when its process is gone. */
    private fun send(target: Messenger, what: Int, payload: String?, key: String = RuntimeContract.EXTRA_STATE) {
        val message = Message.obtain(null, what)
        message.data = Bundle().apply { putString(key, payload) }
        try {
            target.send(message)
        } catch (_: RemoteException) {
            removeSubscriber(target)
        }
    }

    /** Push a state to every subscriber and refresh the notification. */
    private fun publish(state: RuntimeState) {
        currentState = state
        logs.append("[state] ${describe(state)}")
        val payload = RuntimeStateCodec.encode(state)
        val targets = synchronized(stateLock) { subscribers.toList() }
        targets.forEach { send(it, RuntimeContract.MSG_STATE, payload) }
        updateNotification(state)
    }

    // ------------------------------------------------------------------ runtime

    /** Queue a start; a no-op when the host is already alive. */
    private fun requestStart() {
        work.execute {
            val live = nodeProcess
            if (live != null && live.isAlive) {
                publish(currentState)
                return@execute
            }
            startRuntime()
        }
    }

    /** Install if needed, then launch the host. Runs on [work]. */
    private fun startRuntime() {
        stopping = false
        val outcome = try {
            installer.ensureInstalled { phase, progress -> publish(RuntimeState.Installing(phase, progress)) }
        } catch (exception: RuntimeInstaller.InstallException) {
            publish(RuntimeState.Failed(exception.code, exception.message ?: "install failed"))
            return
        } catch (exception: IOException) {
            publish(RuntimeState.Failed(FailureCode.INSTALL_FAILED, exception.message ?: "install failed"))
            return
        }
        if (outcome.extracted) logs.append("[install] extracted in ${outcome.elapsedMillis} ms")
        publish(RuntimeState.Installed(outcome.manifest.dshVersion))
        if (stopping) return
        launchRuntime()
    }

    private fun updateRequestedProfile(raw: String?) {
        if (raw.isNullOrBlank()) return
        val normalized = AndroidProfile.normalizeProfileName(raw)
        if (normalized != activeProfileName) {
            activeProfileName = normalized
            profile = AndroidProfile(paths.home, normalized)
            logs.append("[profile] active profile set to $normalized")
        }
    }

    /** Spawn Node, accept its private 0600 filesystem socket and supervise the auth handshake. Runs on [work]. */
    private fun launchRuntime() {
        val currentProfile = AndroidProfile(paths.home, activeProfileName)
        profile = currentProfile
        try {
            currentProfile.ensureInitialized()
        } catch (exception: IOException) {
            logs.append("[profile] init failed: ${exception.message}")
            publish(RuntimeState.Failed(FailureCode.PROFILE_INIT_FAILED, exception.message ?: "profile init failed"))
            return
        }
        paths.prepareDirectories()
        hostRunner.clearPid()
        hostRunner.linkTools()
        wipeAuthMaterial()
        val server = try {
            HostAuthHandshake.bindPrivateUnixSocket(paths.envIpc, paths.hostSocketFile.name)
        } catch (exception: IOException) {
            publish(RuntimeState.Failed(FailureCode.IPC_FAILED, "cannot open the private socket: ${exception.message}"))
            return
        }
        val handshake = HostAuthHandshake.StateMachine()
        socketServer = server
        authHandshake = handshake
        shutdownLatch = CountDownLatch(1)
        hostPid = null
        publish(RuntimeState.Starting)
        val launched = try {
            hostRunner.launch(hostRunner.spec(activeProfileName))
        } catch (exception: IOException) {
            handshake.clear()
            authHandshake = null
            closeQuietly(server)
            socketServer = null
            publish(RuntimeState.Failed(FailureCode.NODE_MISSING, exception.message ?: "cannot execute the bundled node"))
            return
        }
        nodeProcess = launched
        logs.append("[host] launched")
        scheduleWatchdog(launched)
        // The reader blocks on accept()/readLine(); it must not occupy the lifecycle worker, or a
        // stop request would queue behind it forever.
        reader.execute {
            try {
                supervise(server, handshake, launched)
            } finally {
                watchdogTask?.cancel(false)
                recycle(server, handshake, launched)
            }
        }
    }

    /** Read protocol frames and complete the private credential exchange until the host disconnects. Runs on [reader]. */
    private fun supervise(
        server: HostAuthHandshake.PrivateUnixServer,
        handshake: HostAuthHandshake.StateMachine,
        launched: Process,
    ) {
        val client = try {
            server.acceptVerified(android.os.Process.myUid())
        } catch (exception: SecurityException) {
            logs.append("[ipc] ${exception.message ?: "rejected foreign connection"}")
            if (!stopping) {
                publish(RuntimeState.Failed(FailureCode.HANDSHAKE_FAILED, "a foreign process connected to the private host socket"))
            }
            return
        } catch (_: IOException) {
            if (!stopping) {
                publish(RuntimeState.Failed(FailureCode.HANDSHAKE_TIMEOUT, "the host never connected to the shell"))
            }
            return
        }
        socketClient = client
        val reader = BufferedReader(InputStreamReader(client.inputStream, Charsets.UTF_8))
        while (true) {
            val line = try {
                reader.readLine()
            } catch (_: IOException) {
                null
            } ?: break
            when (val frame = HostFrameCodec.parse(line)) {
                is HostFrame.Starting -> {
                    if (frame.protocolVersion != HostFrameCodec.PROTOCOL_VERSION) {
                        if (!stopping) {
                            publish(
                                RuntimeState.Failed(
                                    FailureCode.HANDSHAKE_FAILED,
                                    "host speaks protocol ${frame.protocolVersion}, the app expects ${HostFrameCodec.PROTOCOL_VERSION}",
                                ),
                            )
                        }
                        return
                    }
                    frame.runtimeVersion?.let { logs.append("[ipc] host runtime $it") }
                    val announced = frame.pid.toInt().takeIf { it > 0 }
                    if (announced != null && announced != hostPid) {
                        hostPid = announced
                        hostRunner.recordPid(announced)
                        logs.append("[ipc] host pid $announced")
                    }
                    val authLine = try {
                        handshake.onStarting(frame)
                    } catch (exception: IllegalStateException) {
                        if (!stopping) {
                            publish(RuntimeState.Failed(FailureCode.HANDSHAKE_FAILED, exception.message ?: "invalid starting handshake"))
                        }
                        return
                    }
                    handshake.credentialCopyForRedaction()?.let { logs.addSecret(it) }
                    try {
                        client.outputStream.apply {
                            write((authLine + "\n").toByteArray(Charsets.UTF_8))
                            flush()
                        }
                        logs.append("[ipc] delivered single-use auth credential over private socket")
                    } catch (exception: IOException) {
                        if (!stopping) {
                            publish(RuntimeState.Failed(FailureCode.IPC_FAILED, "failed to send auth credential: ${exception.message}"))
                        }
                        return
                    }
                }

                is HostFrame.Ready -> {
                    if (!onReady(handshake, frame)) return
                }

                is HostFrame.Fatal -> {
                    publish(RuntimeState.Failed(mapFatal(frame.code), frame.message))
                    shutdownLatch?.countDown()
                    return
                }

                is HostFrame.ShutdownComplete -> {
                    logs.append("[ipc] shutdown complete (exit ${frame.exitCode}, clean=${frame.clean})")
                    logs.append("[host] exited with code ${frame.exitCode}")
                    shutdownLatch?.countDown()
                    return
                }

                null -> logs.append("[ipc] ignored frame: ${line.take(MAX_IGNORED_FRAME_CHARS)}")
            }
        }
        shutdownLatch?.countDown()
        exitCodeOf(launched)?.let { logs.append("[host] exited with code $it") }
        if (stopping) return
        if (currentState is RuntimeState.Running || currentState is RuntimeState.Starting) {
            val exit = exitCodeOf(launched)
            publish(
                RuntimeState.Failed(
                    FailureCode.PROCESS_EXITED,
                    if (exit == null) "the host stopped unexpectedly" else "the host stopped unexpectedly (exit $exit)",
                ),
            )
        }
    }

    /** Publish the settled loopback address and deliver the in-memory credential to the UI process. */
    private fun onReady(handshake: HostAuthHandshake.StateMachine, frame: HostFrame.Ready): Boolean {
        val session = try {
            handshake.onReady(frame)
        } catch (exception: IllegalStateException) {
            if (!stopping) {
                publish(RuntimeState.Failed(FailureCode.HANDSHAKE_FAILED, exception.message ?: "unexpected ready frame"))
            }
            return false
        }
        val pid = session.pid.toInt()
        if (pid > 0 && pid != hostPid) {
            hostPid = pid
            hostRunner.recordPid(pid)
        }
        activeSession?.wipe()
        activeSession = session
        publish(RuntimeState.Running(session.host, session.port, session.pid))
        broadcastAuthSession(session)
        logs.append("[ipc] ready on ${session.host}:${session.port} (pid $pid)")
        return true
    }

    /** Deliver the active loopback session to one subscriber over same-UID Binder IPC. */
    private fun sendAuthSession(target: Messenger, session: HostAuthHandshake.ReadySession) {
        val credential = session.copyCredential() ?: return
        try {
            val message = Message.obtain(null, RuntimeContract.MSG_AUTH_SESSION)
            message.data = Bundle().apply {
                putString(RuntimeContract.EXTRA_AUTH_HOST, session.host)
                putInt(RuntimeContract.EXTRA_AUTH_PORT, session.port)
                putCharArray(RuntimeContract.EXTRA_AUTH_CREDENTIAL, credential)
            }
            try {
                target.send(message)
            } catch (_: RemoteException) {
                removeSubscriber(target)
            }
        } finally {
            HostAuthHandshake.wipe(credential)
        }
    }

    /** Deliver the active loopback session to every connected UI subscriber. */
    private fun broadcastAuthSession(session: HostAuthHandshake.ReadySession) {
        val targets = synchronized(stateLock) { subscribers.toList() }
        targets.forEach { sendAuthSession(it, session) }
    }

    /** Wipe all in-memory auth credentials held by the service. */
    private fun wipeAuthMaterial() {
        activeSession?.wipe()
        activeSession = null
        authHandshake?.clear()
        authHandshake = null
    }

    /** Stop the live host process synchronously on [work] without stopping the service itself. */
    private fun stopHostOnWorker(graceMs: Long) {
        stopping = true
        wipeAuthMaterial()
        if (currentState is RuntimeState.Running || currentState is RuntimeState.Starting) {
            publish(RuntimeState.Stopping)
        }
        val client = socketClient
        if (client != null) {
            try {
                val frame = HostFrameCodec.requestShutdown("user", graceMs)
                client.outputStream.apply {
                    write((frame + "\n").toByteArray(Charsets.UTF_8))
                    flush()
                }
            } catch (_: IOException) {
                // The socket is already gone; the signal path below still stops the process.
            }
        }
        val answered = shutdownLatch?.await(graceMs, TimeUnit.MILLISECONDS) ?: false
        val launched = nodeProcess
        if (launched != null) {
            if (answered) {
                hostRunner.awaitExit(launched, graceMs)
            }
            if (launched.isAlive) hostRunner.terminate(launched, hostPid, graceMs)
        }
        nodeProcess = null
        shutdownLatch = null
        closeQuietly(socketServer)
        socketServer = null
        closeQuietly(socketClient)
        socketClient = null
        hostRunner.clearPid()
    }

    /** Stop the host: `shutdown` frame, wait for the answer, then escalate to signals. Runs on [work]. */
    private fun requestStop() {
        work.execute {
            logs.append("[service] stopping the host gracefully")
            stopHostOnWorker(SHUTDOWN_GRACE_MS)
            publish(if (installer.isInstalled()) readInstalledState() else RuntimeState.NotInstalled)
            demoteFromForeground()
            stopSelf()
        }
    }

    /** Restart the host cleanly with a fresh ephemeral port and fresh 256-bit credential. Runs on [work]. */
    private fun requestRestart() {
        work.execute {
            logs.append("[service] restarting the host with credential rotation")
            stopHostOnWorker(SHUTDOWN_GRACE_MS)
            startRuntime()
        }
    }

    /** Stop, then delete the installed tree so the next start extracts from the APK again. */
    private fun requestReset() {
        work.execute {
            stopping = true
            wipeAuthMaterial()
            val launched = nodeProcess
            if (launched != null) {
                if (launched.isAlive) hostRunner.terminate(launched, hostPid, RESET_GRACE_MS)
            }
            nodeProcess = null
            shutdownLatch = null
            closeQuietly(socketServer)
            socketServer = null
            closeQuietly(socketClient)
            socketClient = null
            hostRunner.clearPid()
            installer.reset()
            publish(RuntimeState.NotInstalled)
            demoteFromForeground()
            stopSelf()
        }
    }

    /**
     * Safe-mode recovery: move the profile patch aside, write the default patch, then
     * restart with the restored bundle list. Runs on [work] so it can never race a start.
     */
    private fun requestRecoverProfile() {
        work.execute {
            val recovery = try {
                profile.recover()
            } catch (exception: IOException) {
                logs.append("[profile] recovery failed: ${exception.message}")
                publish(RuntimeState.Failed(FailureCode.PROFILE_INIT_FAILED, exception.message ?: "profile recovery failed"))
                return@execute
            }
            logs.append("[profile] recovered; backup=${recovery.backup?.name ?: "none"}")
            val targets = synchronized(stateLock) { subscribers.toList() }
            targets.forEach { target ->
                val message = Message.obtain(null, RuntimeContract.MSG_PROFILE_RECOVERED)
                message.data = Bundle().apply {
                    putString(RuntimeContract.EXTRA_PROFILE_BACKUP, recovery.backup?.absolutePath)
                }
                try {
                    target.send(message)
                } catch (_: RemoteException) {
                    removeSubscriber(target)
                }
            }
            requestStart()
        }
    }

    /** Fail the handshake when `ready` never arrives, and stop whatever is left. */
    private fun scheduleWatchdog(launched: Process) {
        watchdogTask = watchdog.schedule({
            if (currentState is RuntimeState.Running || currentState is RuntimeState.Stopping) return@schedule
            if (!launched.isAlive) return@schedule
            wipeAuthMaterial()
            publish(RuntimeState.Failed(FailureCode.HANDSHAKE_TIMEOUT, "the host did not report readiness within ${READY_TIMEOUT_MS / 1000} s"))
            closeQuietly(socketServer)
            hostRunner.terminate(launched, hostPid, WATCHDOG_KILL_MS)
        }, READY_TIMEOUT_MS, TimeUnit.MILLISECONDS)
    }

    /** Close the socket pair, wipe credentials for this boot, and make sure nothing of the host survives. */
    private fun recycle(
        server: HostAuthHandshake.PrivateUnixServer,
        handshake: HostAuthHandshake.StateMachine,
        launched: Process,
    ) {
        handshake.clear()
        if (authHandshake === handshake) authHandshake = null
        if (nodeProcess === launched) {
            activeSession?.wipe()
            activeSession = null
        }
        closeQuietly(server)
        if (socketServer === server) socketServer = null
        closeQuietly(socketClient)
        socketClient = null
        if (launched.isAlive) {
            hostRunner.terminate(launched, hostPid, DESTROY_GRACE_MS)
        } else {
            hostRunner.clearPid()
        }
        if (nodeProcess === launched) nodeProcess = null
    }

    // ------------------------------------------------------------- notification

    /** Post the foreground notification; task 04 §2.3 requires it to be visible while the host runs. */
    private fun promoteToForeground() {
        hintWhenNotificationsAreDenied()
        val notification = buildNotification(currentState)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(RuntimeContract.NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(RuntimeContract.NOTIFICATION_ID, notification)
            }
            foreground = true
        } catch (exception: RuntimeException) {
            publish(RuntimeState.Failed(FailureCode.SERVICE_UNAVAILABLE, exception.message ?: "the platform refused the foreground service"))
            stopSelf()
        }
    }

    /**
     * Android 13+ hides foreground notifications when `POST_NOTIFICATIONS` is denied.
     * The host still runs — task 04 §5.3 only forbids crashing or pretending the
     * notification exists — so this explains the missing shade entry once per start.
     */
    private fun hintWhenNotificationsAreDenied() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (notificationHintShown) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        notificationHintShown = true
        logs.append("[service] notifications are denied; the host still runs, its state stays in the app")
        Toast.makeText(applicationContext, getString(R.string.notification_permission_hint), Toast.LENGTH_LONG).show()
    }

    /** Retract the notification once nothing is running, so the shade does not keep a stale entry. */
    private fun demoteFromForeground() {
        if (!foreground) return
        foreground = false
        stopForeground(STOP_FOREGROUND_REMOVE)
    }

    /** Refresh the notification text for the new state. */
    private fun updateNotification(state: RuntimeState) {
        if (!foreground) return
        getSystemService(NotificationManager::class.java).notify(RuntimeContract.NOTIFICATION_ID, buildNotification(state))
    }

    /** Build the ongoing notification for [state]. */
    private fun buildNotification(state: RuntimeState): Notification {
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = Notification.Builder(this, RuntimeContract.NOTIFICATION_CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_dsh)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(notificationText(state))
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .addAction(
                Notification.Action.Builder(
                    null,
                    getString(R.string.notification_action_stop),
                    PendingIntent.getService(
                        this,
                        1,
                        Intent(this, DshHostService::class.java).setAction(RuntimeContract.ACTION_STOP),
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    ),
                ).build(),
            )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return builder.build()
    }

    /** Localized one-line description of [state] for the notification. */
    private fun notificationText(state: RuntimeState): String = when (state) {
        is RuntimeState.Running -> getString(R.string.notification_text_running, state.host, state.port)
        is RuntimeState.Failed -> getString(R.string.notification_text_failed)
        RuntimeState.Starting, is RuntimeState.Installing, RuntimeState.Stopping -> getString(R.string.notification_text_starting)
        else -> getString(R.string.notification_text_idle)
    }

    /** Create the low-importance channel the host notification uses. */
    private fun createNotificationChannel() {
        val manager = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            RuntimeContract.NOTIFICATION_CHANNEL,
            getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.notification_channel_description)
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    // ------------------------------------------------------------------- helpers

    /** The state a start would begin from, based on what is on disk. */
    private fun readInstalledState(): RuntimeState {
        val manifest = installer.readCurrent() ?: return RuntimeState.NotInstalled
        return RuntimeState.Installed(manifest.dshVersion)
    }

    /** ABI directory the APK ships, which is exactly what the packer built. */
    private fun packagedAbi(): String {
        val libraryDir = File(applicationInfo.nativeLibraryDir)
        if (File(libraryDir, "libdsh_node.so").exists()) {
            // Prefer the directory the platform actually unpacked so the archive always
            // matches the Node binary next to it; it spells the ABI as `arm64`, while the
            // packaged archive is named after the full ABI (`arm64-v8a`).
            RuntimeAbi.fromLibraryDirectory(libraryDir.name)?.let { return it }
        }
        return Build.SUPPORTED_ABIS.firstOrNull() ?: "arm64-v8a"
    }

    /** Short, secret-free description of a state for the log ring. */
    private fun describe(state: RuntimeState): String = when (state) {
        is RuntimeState.Installing -> "installing ${state.phase.wire} ${(state.progress * 100).toInt()}%"
        is RuntimeState.Installed -> "installed ${state.version}"
        is RuntimeState.Running -> "running on ${state.host}:${state.port} pid ${state.pid}"
        is RuntimeState.Failed -> "failed ${state.code.wire}: ${state.message}"
        else -> state.toString()
    }

    /** JSON payload of the newest [limit] log lines plus the sequence of the first one. */
    private fun encodeLogTail(limit: Int): String {
        val tail = logs.snapshot().takeLast(limit.coerceIn(1, MAX_LOG_TAIL))
        val lines = JSONArray()
        tail.forEach { entry -> lines.put(JSONObject().put("seq", entry.seq).put("line", entry.line)) }
        return JSONObject().put("lines", lines).toString()
    }

    /** Exit code when the process already terminated, null while it still runs. */
    private fun exitCodeOf(process: Process): Int? = try {
        if (process.isAlive) null else process.exitValue()
    } catch (_: IllegalThreadStateException) {
        null
    }

    /** Map the bootstrap's `fatal.code` onto the shell's failure vocabulary. */
    private fun mapFatal(code: String): FailureCode = when (code) {
        "READY_TIMEOUT" -> FailureCode.HANDSHAKE_TIMEOUT
        "IPC_UNAVAILABLE", "IPC_BROKEN" -> FailureCode.IPC_FAILED
        "AUTH_FAILED", "PORT_BIND_FAILED" -> FailureCode.HANDSHAKE_FAILED
        else -> FailureCode.HANDSHAKE_FAILED
    }

    /** Close anything closeable, ignoring the already-closed case. */
    private fun closeQuietly(closeable: AutoCloseable?) {
        try {
            closeable?.close()
        } catch (_: IOException) {
            // Closing a socket that the peer already closed is the normal path.
        }
    }

    private companion object {
        /** Logcat tag for the mirrored ring; `adb logcat -s DshHost` follows a device start. */
        const val TAG = "DshHost"

        /** Time the host gets to answer `ready`; the bootstrap's own deadline is 240 s. */
        const val READY_TIMEOUT_MS = 260_000L

        /** How long the host gets after `shutdown` before SIGTERM. */
        const val SHUTDOWN_GRACE_MS = 5_000L

        /** SIGTERM budget during a normal stop. */
        const val DESTROY_GRACE_MS = 1_000L

        /** SIGKILL budget after a watchdog failure. */
        const val WATCHDOG_KILL_MS = 1_000L

        /** Budget when the user explicitly resets the runtime. */
        const val RESET_GRACE_MS = 2_000L

        /** Default number of log lines handed to a subscriber. */
        const val DEFAULT_LOG_TAIL = 200

        /** Upper bound for a log tail request. */
        const val MAX_LOG_TAIL = 2_000

        /** Unparsed frames are logged truncated so the ring stays readable. */
        const val MAX_IGNORED_FRAME_CHARS = 200
    }
}
