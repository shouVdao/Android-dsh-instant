package dev.dshinstant.app.capability

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QrDecoderTest {
    @Test
    fun `decodes a generated QR code`() {
        val text = "https://example.com/pair?token=unit-test"
        val data = render(text, 240)
        assertEquals(text, QrDecoder.decodeLuminance(data, 240, 240))
    }

    @Test
    fun `decodes after a 90 degree rotation`() {
        val text = "dsh://pair/unit-test"
        val data = render(text, 240)
        val rotated = QrDecoder.rotateLuminance(data, 240, 240, 90)
        assertEquals(text, QrDecoder.decodeRotated(rotated, 240, 240, 270))
    }

    @Test
    fun `blank luminance without a QR code returns null`() {
        assertNull(QrDecoder.decodeLuminance(ByteArray(64 * 64) { 255.toByte() }, 64, 64))
        assertNull(QrDecoder.decodeLuminance(ByteArray(0), 0, 0))
    }

    @Test
    fun `rotation round trips on non square frames`() {
        val width = 5
        val height = 3
        val data = ByteArray(width * height) { it.toByte() }
        val rotated = QrDecoder.rotateLuminance(data, width, height, 90)
        val restored = QrDecoder.rotateLuminance(rotated, height, width, 270)
        assertArrayEquals(data, restored)
        val back = QrDecoder.rotateLuminance(
            QrDecoder.rotateLuminance(data, width, height, 180),
            width,
            height,
            180,
        )
        assertArrayEquals(data, back)
    }

    private fun render(text: String, size: Int): ByteArray {
        val matrix = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, size, size)
        return ByteArray(size * size) { index ->
            val x = index % size
            val y = index / size
            if (matrix.get(x, y)) 0.toByte() else 255.toByte()
        }
    }
}
