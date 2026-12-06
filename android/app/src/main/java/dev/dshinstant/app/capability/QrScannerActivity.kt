package dev.dshinstant.app.capability

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.ImageFormat
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.Image
import android.media.ImageReader
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Size
import android.view.Gravity
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Minimal Camera2 preview + YUV QR scanner. Returns the decoded text via
 * [EXTRA_TEXT]; cancellation/back returns USER_CANCELLED, denied permission
 * returns PERMISSION_DENIED. Decoded values are never logged.
 */
class QrScannerActivity : Activity(), SurfaceHolder.Callback {
    private lateinit var surfaceView: SurfaceView
    private lateinit var cameraThread: HandlerThread
    private lateinit var cameraHandler: Handler
    private val decodeExecutor = Executors.newSingleThreadExecutor()
    private val processing = AtomicBoolean(false)
    private val finished = AtomicBoolean(false)

    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null
    private var sensorOrientation = 0
    private var displayRotation = 0
    private var timeoutRunnable: Runnable? = null
    private var timeoutMs = CapabilityContract.DEFAULT_SCAN_TIMEOUT_MS

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        displayRotation = windowManager.defaultDisplay.rotation
        val prompt = intent.getStringExtra(EXTRA_PROMPT)
            ?.take(120)
            ?.takeIf { it.isNotBlank() }
            ?: "Scan a QR code"
        timeoutMs = intent.getLongExtra(EXTRA_TIMEOUT_MS, CapabilityContract.DEFAULT_SCAN_TIMEOUT_MS)
            .coerceIn(10_000L, CapabilityContract.DEFAULT_SCAN_TIMEOUT_MS)

        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        surfaceView = SurfaceView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        root.addView(surfaceView)
        root.addView(
            TextView(this).apply {
                text = prompt
                setTextColor(Color.WHITE)
                textSize = 16f
                gravity = Gravity.CENTER
                layoutParams = FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    120,
                    Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
                )
            },
        )
        setContentView(root)
        surfaceView.holder.addCallback(this)

        timeoutRunnable = Runnable { finishError(CapabilityContract.ERROR_TIMEOUT) }.also {
            Handler(mainLooper).postDelayed(it, timeoutMs)
        }
        cameraThread = HandlerThread("dsh-qr-camera").also { it.start() }
        cameraHandler = Handler(cameraThread.looper)

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA)
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_CAMERA) return
        val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            finishError(CapabilityContract.ERROR_PERMISSION_DENIED)
        } else if (surfaceView.holder.surface?.isValid == true) {
            openCamera()
        }
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            openCamera()
        }
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        closeCamera()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        finishError(CapabilityContract.ERROR_USER_CANCELLED)
    }

    override fun onDestroy() {
        timeoutRunnable?.let { Handler(mainLooper).removeCallbacks(it) }
        closeCamera()
        cameraThread.quitSafely()
        decodeExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun openCamera() {
        if (cameraDevice != null) return
        val manager = getSystemService(CameraManager::class.java)
        if (manager == null) {
            finishError(CapabilityContract.ERROR_UNAVAILABLE)
            return
        }
        try {
            val ids = manager.cameraIdList
            if (ids.isEmpty()) {
                finishError(CapabilityContract.ERROR_UNAVAILABLE)
                return
            }
            var chosen = ids.first()
            for (id in ids) {
                val characteristics = manager.getCameraCharacteristics(id)
                if (characteristics.get(CameraCharacteristics.LENS_FACING) ==
                    CameraCharacteristics.LENS_FACING_BACK
                ) {
                    chosen = id
                }
            }
            sensorOrientation = manager.getCameraCharacteristics(chosen)
                .get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
            manager.openCamera(chosen, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    cameraDevice = camera
                    createSession(camera)
                }

                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    cameraDevice = null
                    finishError(CapabilityContract.ERROR_UNAVAILABLE)
                }

                override fun onError(camera: CameraDevice, error: Int) {
                    camera.close()
                    cameraDevice = null
                    finishError(CapabilityContract.ERROR_UNAVAILABLE)
                }
            }, cameraHandler)
        } catch (error: SecurityException) {
            finishError(CapabilityContract.ERROR_PERMISSION_DENIED)
        } catch (error: CameraAccessException) {
            finishError(CapabilityContract.ERROR_UNAVAILABLE)
        } catch (error: RuntimeException) {
            finishError(CapabilityContract.ERROR_UNAVAILABLE)
        }
    }

    private fun createSession(camera: CameraDevice) {
        val surface = surfaceView.holder.surface ?: return
        val size = chooseSize(camera) ?: Size(1280, 720)
        val reader = ImageReader.newInstance(size.width, size.height, ImageFormat.YUV_420_888, 2)
        imageReader = reader
        reader.setOnImageAvailableListener({ source ->
            val image = try {
                source.acquireLatestImage()
            } catch (error: IllegalStateException) {
                null
            } ?: return@setOnImageAvailableListener
            if (!processing.compareAndSet(false, true)) {
                image.close()
                return@setOnImageAvailableListener
            }
            val width = image.width
            val height = image.height
            val data = try {
                copyLuminance(image)
            } finally {
                image.close()
            }
            decodeExecutor.execute {
                try {
                    val rotation = scanRotation()
                    val text = QrDecoder.decodeRotated(data, width, height, rotation)
                    if (text != null) finishSuccess(text)
                } finally {
                    processing.set(false)
                }
            }
        }, cameraHandler)

        try {
            camera.createCaptureSession(
                listOf(surface, reader.surface),
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {
                        captureSession = session
                        try {
                            val request = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                                addTarget(surface)
                                addTarget(reader.surface)
                                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                            }
                            session.setRepeatingRequest(request.build(), null, cameraHandler)
                        } catch (error: CameraAccessException) {
                            finishError(CapabilityContract.ERROR_UNAVAILABLE)
                        } catch (error: IllegalStateException) {
                            finishError(CapabilityContract.ERROR_UNAVAILABLE)
                        }
                    }

                    override fun onConfigureFailed(session: CameraCaptureSession) {
                        finishError(CapabilityContract.ERROR_UNAVAILABLE)
                    }
                },
                cameraHandler,
            )
        } catch (error: CameraAccessException) {
            finishError(CapabilityContract.ERROR_UNAVAILABLE)
        } catch (error: IllegalStateException) {
            finishError(CapabilityContract.ERROR_UNAVAILABLE)
        }
    }

    private fun chooseSize(camera: CameraDevice): Size? {
        val characteristics = try {
            getSystemService(CameraManager::class.java)
                ?.getCameraCharacteristics(camera.id)
        } catch (error: RuntimeException) {
            null
        } ?: return null
        val formats = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            ?: return null
        val sizes = formats.getOutputSizes(ImageFormat.YUV_420_888) ?: return null
        return sizes
            .filter { it.width <= 1280 && it.height <= 1280 }
            .minByOrNull { kotlin.math.abs(it.width.toLong() * it.height - 1280L * 720L) }
            ?: sizes.minByOrNull { it.width.toLong() * it.height }
    }

    private fun copyLuminance(image: Image): ByteArray {
        val plane = image.planes[0]
        val width = image.width
        val height = image.height
        val rowStride = plane.rowStride
        val pixelStride = plane.pixelStride
        val output = ByteArray(width * height)
        val buffer = plane.buffer
        if (pixelStride == 1 && rowStride == width) {
            buffer.get(output, 0, minOf(buffer.remaining(), output.size))
            return output
        }
        val row = ByteArray(rowStride)
        for (y in 0 until height) {
            val start = y * rowStride
            if (start >= buffer.limit()) break
            buffer.position(start)
            val length = minOf(rowStride, buffer.remaining())
            buffer.get(row, 0, length)
            val base = y * width
            for (x in 0 until width) {
                val index = x * pixelStride
                if (index < length) output[base + x] = row[index]
            }
        }
        return output
    }

    private fun scanRotation(): Int {
        val display = when (displayRotation) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
        val total = (sensorOrientation - display + 360) % 360
        return when (total) {
            90, 180, 270 -> total
            else -> 0
        }
    }

    private fun finishSuccess(text: String) {
        if (!finished.compareAndSet(false, true)) return
        setResult(
            RESULT_OK,
            Intent().putExtra(EXTRA_TEXT, text).putExtra(EXTRA_FORMAT, "qr"),
        )
        finish()
    }

    private fun finishError(code: String) {
        if (!finished.compareAndSet(false, true)) return
        setResult(RESULT_CANCELED, Intent().putExtra(EXTRA_ERROR_CODE, code))
        finish()
    }

    private fun closeCamera() {
        try {
            captureSession?.close()
        } catch (error: RuntimeException) {
            // already closed
        }
        captureSession = null
        try {
            cameraDevice?.close()
        } catch (error: RuntimeException) {
            // already closed
        }
        cameraDevice = null
        try {
            imageReader?.close()
        } catch (error: RuntimeException) {
            // already closed
        }
        imageReader = null
    }

    companion object {
        const val ACTION_SCAN_QR = "dev.dshinstant.app.action.SCAN_QR"
        const val EXTRA_PROMPT = "dev.dshinstant.app.extra.SCAN_PROMPT"
        const val EXTRA_TIMEOUT_MS = "dev.dshinstant.app.extra.SCAN_TIMEOUT_MS"
        const val EXTRA_TEXT = "dev.dshinstant.app.extra.SCAN_TEXT"
        const val EXTRA_FORMAT = "dev.dshinstant.app.extra.SCAN_FORMAT"
        const val EXTRA_ERROR_CODE = CapabilityContract.EXTRA_ERROR_CODE
        private const val REQUEST_CAMERA = 0x51
    }
}
