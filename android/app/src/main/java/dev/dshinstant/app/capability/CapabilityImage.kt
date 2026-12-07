package dev.dshinstant.app.capability

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.os.Build
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Native Android raster decoder / rotator / resizer / encoder backing the Node
 * `sharp` shim (`runtime-builder/android/sharp-shim.mjs`).
 *
 * All file paths are strictly confined to the app's own `filesDir` or `cacheDir`
 * via canonical path checks so the capability channel never reads or writes
 * arbitrary locations on disk.
 */
internal class CapabilityImage(private val context: Context) {

    fun process(params: JSONObject?): JSONObject {
        val rawInput = CapabilityJson.readString(params, "inputPath", 2048)
            ?: throw invalidParams("image.process requires inputPath")
        val mode = CapabilityJson.readString(params, "mode", 16)
            ?: throw invalidParams("image.process requires mode")
        if (mode != "decode" && mode != "jpeg" && mode != "webp") {
            throw invalidParams("unsupported image.process mode: $mode")
        }

        val allowedRoots = listOf(context.filesDir, context.cacheDir)
        val inputFile = requireConfinedFile(rawInput, allowedRoots, "inputPath")
        if (!inputFile.isFile) {
            throw CapabilityException(CapabilityContract.ERROR_BAD_REQUEST, "input image file does not exist")
        }

        val outputFile = if (mode == "jpeg" || mode == "webp") {
            val rawOutput = CapabilityJson.readString(params, "outputPath", 2048)
                ?: throw invalidParams("image.process mode=$mode requires outputPath")
            requireConfinedFile(rawOutput, allowedRoots, "outputPath")
        } else {
            null
        }

        val rotate = params?.optBoolean("rotate", false) ?: false
        val orientation = (params?.optInt("orientation", 1) ?: 1).coerceIn(1, 8)
        val resizeWidth = positiveIntOrNull(params, "resizeWidth")
        val resizeHeight = positiveIntOrNull(params, "resizeHeight")
        val withoutEnlargement = params?.optBoolean("withoutEnlargement", true) ?: true
        val quality = (params?.optInt("quality", 85) ?: 85).coerceIn(1, 100)

        // 1. Inspect bounds first to validate format and compute safe downsampling.
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(inputFile.absolutePath, bounds)
        val rawWidth = bounds.outWidth
        val rawHeight = bounds.outHeight
        if (rawWidth <= 0 || rawHeight <= 0) {
            throw CapabilityException(CapabilityContract.ERROR_BAD_REQUEST, "image could not be decoded")
        }

        val transposed = rotate && orientation >= 5
        val orientedW = if (transposed) rawHeight else rawWidth
        val orientedH = if (transposed) rawWidth else rawHeight
        val (targetW, targetH) = computeResizeDimensions(
            srcWidth = orientedW,
            srcHeight = orientedH,
            maxWidth = resizeWidth,
            maxHeight = resizeHeight,
            withoutEnlargement = withoutEnlargement,
        )

        val sampleSize = if (mode == "decode") {
            // Decode-validation path: keep memory bounded for huge images while proving raster decodability.
            computeInSampleSize(rawWidth, rawHeight, MAX_DECODE_VALIDATE_EDGE, MAX_DECODE_VALIDATE_EDGE)
        } else {
            val reqRawW = if (transposed) targetH else targetW
            val reqRawH = if (transposed) targetW else targetH
            computeInSampleSize(rawWidth, rawHeight, reqRawW * 2, reqRawH * 2)
        }

        val decodeOpts = BitmapFactory.Options().apply {
            inPreferredConfig = Bitmap.Config.ARGB_8888
            inSampleSize = sampleSize
        }
        val decoded = try {
            BitmapFactory.decodeFile(inputFile.absolutePath, decodeOpts)
        } catch (oom: OutOfMemoryError) {
            throw CapabilityException(CapabilityContract.ERROR_PAYLOAD_TOO_LARGE, "image is too large to decode")
        } ?: throw CapabilityException(CapabilityContract.ERROR_BAD_REQUEST, "image could not be decoded")

        var current: Bitmap = decoded
        try {
            val hasAlpha = current.hasAlpha()
            if (mode == "decode") {
                return JSONObject()
                    .put("width", rawWidth)
                    .put("height", rawHeight)
                    .put("hasAlpha", hasAlpha)
            }

            if (rotate && orientation in 2..8) {
                val matrix = orientationMatrix(orientation)
                val rotated = Bitmap.createBitmap(current, 0, 0, current.width, current.height, matrix, true)
                if (rotated !== current) {
                    current.recycle()
                    current = rotated
                }
            }

            if (current.width != targetW || current.height != targetH) {
                val scaled = Bitmap.createScaledBitmap(current, targetW, targetH, true)
                if (scaled !== current) {
                    current.recycle()
                    current = scaled
                }
            }

            val dest = outputFile!!
            dest.parentFile?.let { parent ->
                if (!parent.isDirectory && !parent.mkdirs() && !parent.isDirectory) {
                    throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "cannot create output directory")
                }
            }

            val compressFormat = when (mode) {
                "jpeg" -> Bitmap.CompressFormat.JPEG
                "webp" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    Bitmap.CompressFormat.WEBP_LOSSY
                } else {
                    @Suppress("DEPRECATION")
                    Bitmap.CompressFormat.WEBP
                }
                else -> throw invalidParams("unsupported mode")
            }

            val ok = try {
                FileOutputStream(dest).use { out ->
                    current.compress(compressFormat, quality, out).also { out.flush() }
                }
            } catch (error: IOException) {
                throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "failed to write encoded image")
            }
            if (!ok || !dest.isFile || dest.length() == 0L) {
                throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "image encoder produced no output")
            }

            return JSONObject()
                .put("width", current.width)
                .put("height", current.height)
                .put("hasAlpha", if (mode == "jpeg") false else current.hasAlpha())
                .put("bytes", dest.length())
        } finally {
            if (!current.isRecycled) current.recycle()
        }
    }

    private fun positiveIntOrNull(params: JSONObject?, key: String): Int? {
        if (params == null || !params.has(key) || params.isNull(key)) return null
        val raw = params.opt(key)
        if (raw !is Number) throw invalidParams("$key must be a number")
        val value = raw.toInt()
        if (value <= 0) throw invalidParams("$key must be positive")
        return value
    }

    private fun orientationMatrix(orientation: Int): Matrix = Matrix().apply {
        when (orientation) {
            2 -> postScale(-1f, 1f)
            3 -> postRotate(180f)
            4 -> postScale(1f, -1f)
            5 -> {
                postRotate(90f)
                postScale(-1f, 1f)
            }
            6 -> postRotate(90f)
            7 -> {
                postRotate(270f)
                postScale(-1f, 1f)
            }
            8 -> postRotate(270f)
        }
    }

    companion object {
        private const val MAX_DECODE_VALIDATE_EDGE = 4096

        /**
         * Resolve [rawPath] canonically and verify it resides strictly inside
         * one of [allowedRoots] (fail-closed).
         */
        fun requireConfinedFile(rawPath: String, allowedRoots: List<File>, fieldName: String): File {
            if (rawPath.contains('\u0000')) {
                throw invalidParams("$fieldName contains NUL byte")
            }
            val canonical = try {
                File(rawPath).canonicalFile
            } catch (_: IOException) {
                throw invalidParams("$fieldName could not be canonicalized")
            }
            if (!isPathInsideRoots(canonical, allowedRoots)) {
                throw invalidParams("$fieldName must be inside app-private storage")
            }
            return canonical
        }

        fun isPathInsideRoots(candidate: File, allowedRoots: List<File>): Boolean {
            val target = candidate.path
            for (root in allowedRoots) {
                val rootPath = try {
                    root.canonicalPath
                } catch (_: IOException) {
                    continue
                }
                val prefix = if (rootPath.endsWith(File.separator)) rootPath else rootPath + File.separator
                if (target.startsWith(prefix)) return true
            }
            return false
        }

        /** Compute Sharp-compatible `fit: 'inside'` dimensions. */
        fun computeResizeDimensions(
            srcWidth: Int,
            srcHeight: Int,
            maxWidth: Int?,
            maxHeight: Int?,
            withoutEnlargement: Boolean,
        ): Pair<Int, Int> {
            if (maxWidth == null && maxHeight == null) return srcWidth to srcHeight
            val scaleW = if (maxWidth != null) maxWidth.toDouble() / srcWidth.toDouble() else Double.POSITIVE_INFINITY
            val scaleH = if (maxHeight != null) maxHeight.toDouble() / srcHeight.toDouble() else Double.POSITIVE_INFINITY
            val scale = min(scaleW, scaleH)
            if (withoutEnlargement && scale >= 1.0) return srcWidth to srcHeight
            val outW = max(1, (srcWidth * scale).roundToInt())
            val outH = max(1, (srcHeight * scale).roundToInt())
            return outW to outH
        }

        /** Compute power-of-two BitmapFactory `inSampleSize` while keeping decoded size >= requested. */
        fun computeInSampleSize(srcWidth: Int, srcHeight: Int, reqWidth: Int, reqHeight: Int): Int {
            var sample = 1
            while ((srcWidth / (sample * 2)) >= reqWidth && (srcHeight / (sample * 2)) >= reqHeight) {
                sample *= 2
            }
            return sample
        }
    }
}
