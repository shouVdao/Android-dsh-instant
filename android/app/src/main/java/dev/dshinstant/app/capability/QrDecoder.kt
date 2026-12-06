package dev.dshinstant.app.capability

import com.google.zxing.BinaryBitmap
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

/**
 * Pure QR decoding from a packed luminance (Y-plane) frame. Kept free of
 * Android types so it is unit-testable on the JVM.
 *
 * Decoded payloads are returned to the caller and never logged.
 */
object QrDecoder {
    fun decodeLuminance(data: ByteArray, width: Int, height: Int): String? {
        if (width <= 0 || height <= 0 || data.size < width * height) return null
        return try {
            val source = PlanarYUVLuminanceSource(
                data.copyOf(width * height),
                width,
                height,
                0,
                0,
                width,
                height,
                false,
            )
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            QRCodeReader().decode(bitmap).text
        } catch (error: NotFoundException) {
            null
        } catch (error: ReaderException) {
            null
        } catch (error: RuntimeException) {
            null
        }
    }

    fun decodeRotated(data: ByteArray, width: Int, height: Int, rotationDegrees: Int): String? {
        val normalized = ((rotationDegrees % 360) + 360) % 360
        if (normalized == 0) return decodeLuminance(data, width, height)
        val rotated = rotateLuminance(data, width, height, normalized)
        val rotatedWidth = if (normalized == 180) width else height
        val rotatedHeight = if (normalized == 180) height else width
        return decodeLuminance(rotated, rotatedWidth, rotatedHeight)
    }

    fun rotateLuminance(data: ByteArray, width: Int, height: Int, rotationDegrees: Int): ByteArray {
        val output = ByteArray(width * height)
        when (rotationDegrees) {
            90 -> for (y in 0 until height) {
                for (x in 0 until width) {
                    output[(height - 1 - y) + x * height] = data[y * width + x]
                }
            }
            180 -> for (y in 0 until height) {
                for (x in 0 until width) {
                    output[(height - 1 - y) * width + (width - 1 - x)] = data[y * width + x]
                }
            }
            270 -> for (y in 0 until height) {
                for (x in 0 until width) {
                    output[y + (width - 1 - x) * height] = data[y * width + x]
                }
            }
            else -> data.copyInto(output)
        }
        return output
    }
}
