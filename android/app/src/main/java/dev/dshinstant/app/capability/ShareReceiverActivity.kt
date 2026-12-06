package dev.dshinstant.app.capability

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import dev.dshinstant.app.security.SafeUriPolicy
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Receives ACTION_SEND / ACTION_SEND_MULTIPLE / ACTION_VIEW from other apps.
 *
 * Security contract: every URI must pass [SafeUriPolicy] before it is read;
 * anything else is dropped silently (no error dialog, no URI in logs). Files
 * are stream-copied into `filesDir/incoming-shares/` with a 32 MB batch cap.
 */
class ShareReceiverActivity : Activity() {
    private val handled = AtomicBoolean(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (handled.compareAndSet(false, true)) {
            val appContext = applicationContext
            Thread({
                try {
                    handle(intent, appContext)
                } catch (error: Throwable) {
                    Log.w(TAG, "share import failed")
                } finally {
                    runOnUiThread { finishAndRemoveTask() }
                }
            }, "dsh-share-import").start()
        } else {
            finishAndRemoveTask()
        }
    }

    private fun handle(intent: Intent?, context: android.content.Context) {
        val action = intent?.action ?: return
        val resolver = SafeUriPolicy.androidResolver(packageManager)
        val staged = StagedFiles(context)
        staged.cleanupExpired()

        val rawUris = when (action) {
            Intent.ACTION_SEND -> listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
            Intent.ACTION_SEND_MULTIPLE ->
                intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM) ?: emptyList()
            Intent.ACTION_VIEW -> listOfNotNull(intent.data)
            else -> return
        }.ifEmpty { clipDataUris(intent) }
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        val declaredMime = intent.type
        Log.w(TAG, "share intent: ${rawUris.size} uri(s), text=${!text.isNullOrBlank()}")

        val files = ArrayList<JSONObject>(rawUris.size)
        val providers = ArrayList<String>(rawUris.size)
        var totalBytes = 0L
        for (raw in rawUris.take(MAX_FILES)) {
            val decision = SafeUriPolicy.validateExternalContentUri(
                rawUri = raw.toString(),
                ownPackageName = packageName,
                resolver = resolver,
            )
            if (decision !is SafeUriPolicy.UriDecision.Allowed) {
                val rejected = decision as SafeUriPolicy.UriDecision.Rejected
                Log.w(TAG, "share uri rejected: ${rejected.reason}")
                continue
            }
            val uri = Uri.parse(decision.uriString)
            Log.w(TAG, "share uri accepted: provider=${decision.providerPackage}")
            val file = try {
                staged.stageShare(uri, declaredMime)?.also { stagedFile ->
                    Log.w(TAG, "share uri staged: ${stagedFile.optString("name")} ${stagedFile.optLong("size")} bytes")
                }
            } catch (error: CapabilityException) {
                Log.w(TAG, "share uri not staged: ${error.code}")
                null
            } catch (error: Exception) {
                Log.w(TAG, "share uri handling failed: ${error.javaClass.simpleName}: ${error.message}")
                null
            } ?: continue
            val size = file.optLong("size", 0L)
            if (totalBytes + size > CapabilityContract.MAX_INCOMING_SHARE_BYTES) continue
            totalBytes += size
            files.add(file)
            providers.add(decision.providerPackage)
        }
        if (files.isEmpty() && text.isNullOrBlank()) return

        CapabilityRuntime.ensureStarted(context)
        val payload = staged.buildSharePayload(files, text, providers)
        CapabilityRuntime.publishShare(payload)
    }

    private fun clipDataUris(intent: Intent): List<Uri> {
        val clip = intent.clipData ?: return emptyList()
        return (0 until clip.itemCount).mapNotNull { index -> clip.getItemAt(index).uri }
    }

    private companion object {
        const val TAG = "DshShare"
        const val MAX_FILES = 8
    }
}
