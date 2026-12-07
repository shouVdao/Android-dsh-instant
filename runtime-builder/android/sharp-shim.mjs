/**
 * Android `sharp` compatibility shim for `@deepseek-ai/dsh-attachment-local`.
 *
 * `@deepseek-ai/dsh-attachment-local` relies on `sharp` (native libvips) for:
 *  - `sharp(buf).metadata()` (format, dimensions, orientation, alpha, metadata flags)
 *  - `sharp(buf).raw().toBuffer()` (full raster decode verification)
 *  - `sharp(buf).rotate().toColourspace('srgb').resize(...).clone().jpeg()/webp().toBuffer({ resolveWithObject: true })`
 *
 * On Android (`process.platform === 'android'`), `sharp` has no prebuilt native
 * binary. This shim parses PNG/JPEG/WebP/GIF container headers directly in pure JS
 * (including JPEG EXIF orientation & ICC/XMP/IPTC/tEXt metadata flags) and delegates
 * raster decoding, EXIF rotation, aspect-preserving resizing, and JPEG/WebP encoding
 * to Android's native `BitmapFactory`/`Bitmap.compress` via the app-private
 * capability socket (`image.process`) using app-private temporary files.
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const SHARP_BACKEND_OVERRIDE = Symbol.for('dsh.android.sharpBackend')
const IPC_TIMEOUT_MS = 60_000
let nextRequestId = 1

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (typeof input === 'string') return fs.readFileSync(input)
  throw new TypeError('android sharp shim expects Buffer, Uint8Array, or file path')
}

/**
 * Parse EXIF TIFF header inside a JPEG APP1 payload to extract tag 0x0112 (Orientation).
 * Returns an integer 1..8 or undefined if absent/unparsable.
 */
function parseExifOrientation(buf, start, end) {
  if (end - start < 14) return undefined
  // "Exif\0\0"
  if (
    buf[start] !== 0x45 || buf[start + 1] !== 0x78 || buf[start + 2] !== 0x69 ||
    buf[start + 3] !== 0x66 || buf[start + 4] !== 0x00 || buf[start + 5] !== 0x00
  ) {
    return undefined
  }
  const tiff = start + 6
  const byteOrder = buf.readUInt16BE(tiff)
  const littleEndian = byteOrder === 0x4949
  if (!littleEndian && byteOrder !== 0x4d4d) return undefined
  const read16 = (off) => (littleEndian ? buf.readUInt16LE(off) : buf.readUInt16BE(off))
  const read32 = (off) => (littleEndian ? buf.readUInt32LE(off) : buf.readUInt32BE(off))
  if (read16(tiff + 2) !== 42) return undefined
  const ifdOffset = read32(tiff + 4)
  const ifd = tiff + ifdOffset
  if (ifd < tiff || ifd + 2 > end) return undefined
  const entries = read16(ifd)
  for (let i = 0; i < entries; i += 1) {
    const entry = ifd + 2 + i * 12
    if (entry + 12 > end) break
    const tag = read16(entry)
    if (tag === 0x0112) {
      const value = read16(entry + 8)
      return value >= 1 && value <= 8 ? value : undefined
    }
  }
  return undefined
}

function parsePngHeader(buf) {
  if (buf.length < 33) throw new Error('PNG buffer too small')
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  const bitDepth = buf[24]
  const colorType = buf[25]
  if (width <= 0 || height <= 0) throw new Error('PNG has invalid dimensions')

  let hasAlpha = colorType === 4 || colorType === 6
  let pages = 1
  let hasProfile = false
  let icc
  let exif
  let xmp
  let comments

  let offset = 8
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const next = dataStart + length + 4
    if (next > buf.length) break
    if (type === 'tRNS') {
      hasAlpha = true
    } else if (type === 'acTL' && length >= 4) {
      pages = Math.max(1, buf.readUInt32BE(dataStart))
    } else if (type === 'iCCP') {
      hasProfile = true
      icc = Buffer.alloc(1)
    } else if (type === 'eXIf') {
      exif = Buffer.alloc(1)
    } else if (type === 'iTXt' || type === 'tEXt' || type === 'zTXt') {
      const snippet = buf.toString('latin1', dataStart, Math.min(dataStart + 32, dataStart + length))
      if (snippet.startsWith('XML:com.adobe.xmp')) {
        xmp = Buffer.alloc(1)
      } else {
        comments = [{ keyword: type, text: '' }]
      }
    } else if (type === 'IEND') {
      break
    }
    offset = next
  }

  return {
    format: 'png',
    width,
    height,
    pages,
    depth: bitDepth === 16 ? 'ushort' : 'uchar',
    space: 'srgb',
    hasAlpha,
    hasProfile,
    ...(icc ? { icc } : {}),
    ...(exif ? { exif } : {}),
    ...(xmp ? { xmp } : {}),
    ...(comments ? { comments } : {}),
  }
}

function parseJpegHeader(buf) {
  let width = 0
  let height = 0
  let precision = 8
  let components = 3
  let orientation
  let hasProfile = false
  let exif
  let xmp
  let icc
  let iptc
  let comments

  let offset = 2
  while (offset + 4 <= buf.length) {
    // Skip padding 0xFF bytes.
    while (offset < buf.length && buf[offset] !== 0xff) offset += 1
    while (offset < buf.length && buf[offset] === 0xff) offset += 1
    if (offset >= buf.length) break
    const marker = buf[offset]
    offset += 1

    // Standalone markers without length.
    if (marker === 0xd9 || marker === 0xda) break // EOI or SOS
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue
    if (offset + 2 > buf.length) break
    const segLen = buf.readUInt16BE(offset)
    if (segLen < 2 || offset + segLen > buf.length) break
    const payloadStart = offset + 2
    const payloadEnd = offset + segLen

    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof && payloadEnd - payloadStart >= 6) {
      precision = buf[payloadStart]
      height = buf.readUInt16BE(payloadStart + 1)
      width = buf.readUInt16BE(payloadStart + 3)
      components = buf[payloadStart + 5]
    } else if (marker === 0xe1) {
      if (payloadEnd - payloadStart >= 6 && buf.toString('ascii', payloadStart, payloadStart + 4) === 'Exif') {
        exif = Buffer.alloc(1)
        const parsedOrientation = parseExifOrientation(buf, payloadStart, payloadEnd)
        if (parsedOrientation !== undefined) orientation = parsedOrientation
      } else if (
        payloadEnd - payloadStart >= 29 &&
        buf.toString('ascii', payloadStart, payloadStart + 29) === 'http://ns.adobe.com/xap/1.0/\0'
      ) {
        xmp = Buffer.alloc(1)
      }
    } else if (marker === 0xe2) {
      if (
        payloadEnd - payloadStart >= 12 &&
        buf.toString('ascii', payloadStart, payloadStart + 12) === 'ICC_PROFILE\0'
      ) {
        hasProfile = true
        icc = Buffer.alloc(1)
      }
    } else if (marker === 0xed) {
      if (
        payloadEnd - payloadStart >= 14 &&
        buf.toString('ascii', payloadStart, payloadStart + 14) === 'Photoshop 3.0\0'
      ) {
        iptc = Buffer.alloc(1)
      }
    } else if (marker === 0xfe) {
      comments = [{ keyword: 'comment', text: '' }]
    }

    offset = payloadEnd
  }

  if (width <= 0 || height <= 0) throw new Error('JPEG missing SOF dimensions')

  return {
    format: 'jpeg',
    width,
    height,
    pages: 1,
    depth: precision > 8 ? 'ushort' : 'uchar',
    space: components === 4 ? 'cmyk' : 'srgb',
    hasAlpha: false,
    hasProfile,
    ...(orientation !== undefined ? { orientation } : {}),
    ...(exif ? { exif } : {}),
    ...(xmp ? { xmp } : {}),
    ...(icc ? { icc } : {}),
    ...(iptc ? { iptc } : {}),
    ...(comments ? { comments } : {}),
  }
}

function parseWebpHeader(buf) {
  if (buf.length < 21) throw new Error('WebP buffer too small')
  let width = 0
  let height = 0
  let hasAlpha = false
  let pages = 1
  let hasProfile = false
  let exif
  let xmp
  let icc

  let offset = 12
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    const dataStart = offset + 8
    const paddedSize = size + (size & 1)
    if (dataStart + size > buf.length) break

    if (fourcc === 'VP8X' && size >= 10) {
      const flags = buf[dataStart]
      if (flags & 0x02) pages = 2
      if (flags & 0x04) xmp = Buffer.alloc(1)
      if (flags & 0x08) exif = Buffer.alloc(1)
      if (flags & 0x10) hasAlpha = true
      if (flags & 0x20) {
        hasProfile = true
        icc = Buffer.alloc(1)
      }
      width = 1 + (buf[dataStart + 4] | (buf[dataStart + 5] << 8) | (buf[dataStart + 6] << 16))
      height = 1 + (buf[dataStart + 7] | (buf[dataStart + 8] << 8) | (buf[dataStart + 9] << 16))
    } else if (fourcc === 'VP8 ' && size >= 10 && width === 0) {
      if (buf[dataStart + 3] === 0x9d && buf[dataStart + 4] === 0x01 && buf[dataStart + 5] === 0x2a) {
        width = buf.readUInt16LE(dataStart + 6) & 0x3fff
        height = buf.readUInt16LE(dataStart + 8) & 0x3fff
      }
    } else if (fourcc === 'VP8L' && size >= 5 && width === 0) {
      if (buf[dataStart] === 0x2f) {
        const bits = buf.readUInt32LE(dataStart + 1)
        width = (bits & 0x3fff) + 1
        height = ((bits >>> 14) & 0x3fff) + 1
        if ((bits >>> 28) & 1) hasAlpha = true
      }
    } else if (fourcc === 'ALPH') {
      hasAlpha = true
    } else if (fourcc === 'EXIF') {
      exif = Buffer.alloc(1)
    } else if (fourcc === 'XMP ') {
      xmp = Buffer.alloc(1)
    } else if (fourcc === 'ICCP') {
      hasProfile = true
      icc = Buffer.alloc(1)
    }

    offset = dataStart + paddedSize
  }

  if (width <= 0 || height <= 0) throw new Error('WebP missing frame dimensions')

  return {
    format: 'webp',
    width,
    height,
    pages,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha,
    hasProfile,
    ...(exif ? { exif } : {}),
    ...(xmp ? { xmp } : {}),
    ...(icc ? { icc } : {}),
  }
}

function parseGifHeader(buf) {
  if (buf.length < 14) throw new Error('GIF buffer too small')
  const width = buf.readUInt16LE(6)
  const height = buf.readUInt16LE(8)
  if (width <= 0 || height <= 0) throw new Error('GIF has invalid dimensions')

  const packed = buf[10]
  let offset = 13
  if (packed & 0x80) {
    offset += 3 * (1 << ((packed & 0x07) + 1))
  }

  let frames = 0
  let hasAlpha = false
  while (offset < buf.length) {
    const block = buf[offset]
    offset += 1
    if (block === 0x3b) break // Trailer
    if (block === 0x21) {
      if (offset >= buf.length) break
      const label = buf[offset]
      offset += 1
      if (label === 0xf9 && offset + 5 <= buf.length && buf[offset] === 4) {
        if (buf[offset + 1] & 0x01) hasAlpha = true
      }
      while (offset < buf.length) {
        const subLen = buf[offset]
        offset += 1
        if (subLen === 0) break
        offset += subLen
      }
    } else if (block === 0x2c) {
      frames += 1
      if (offset + 9 > buf.length) break
      const imgPacked = buf[offset + 8]
      offset += 9
      if (imgPacked & 0x80) {
        offset += 3 * (1 << ((imgPacked & 0x07) + 1))
      }
      if (offset >= buf.length) break
      offset += 1 // LZW minimum code size
      while (offset < buf.length) {
        const subLen = buf[offset]
        offset += 1
        if (subLen === 0) break
        offset += subLen
      }
      if (frames > 1) break
    } else {
      break
    }
  }

  return {
    format: 'gif',
    width,
    height,
    pages: Math.max(1, frames),
    depth: 'uchar',
    space: 'srgb',
    hasAlpha,
    hasProfile: false,
  }
}

/** Parse PNG, JPEG, WebP, or GIF header metadata directly in pure JS. */
export function parseImageHeader(input) {
  const buf = toBuffer(input)
  if (buf.length < 12) throw new Error('Unsupported or truncated image buffer')

  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return parsePngHeader(buf)
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return parseJpegHeader(buf)
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return parseWebpHeader(buf)
  }
  const gifSig = buf.toString('ascii', 0, 6)
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return parseGifHeader(buf)
  }
  throw new Error('Input buffer contains unsupported image format')
}

function resolveScratchDir() {
  const base = process.env.DSH_HOME || process.env.TMPDIR || os.tmpdir()
  const dir = path.join(base, 'tmp')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function callCapabilitySocket(method, params) {
  const socketPath = process.env.DSH_ANDROID_CAPABILITY_SOCKET
  if (!socketPath) {
    return Promise.reject(
      new Error('Android capability socket is not configured (DSH_ANDROID_CAPABILITY_SOCKET)'),
    )
  }
  const id = nextRequestId++
  const frame = `${JSON.stringify({ protocolVersion: 1, type: 'request', id, method, params })}\n`

  return new Promise((resolve, reject) => {
    let settled = false
    let buffer = ''
    const socket = net.createConnection({ path: socketPath })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(`Android capability ${method} timed out`))
    }, IPC_TIMEOUT_MS)

    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.end()
      socket.destroy()
      fn(value)
    }

    socket.once('error', (error) => finish(reject, error))
    socket.once('connect', () => {
      socket.write(frame, 'utf8')
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let nl
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line) continue
        let parsed
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        if (parsed.type !== 'response' || parsed.id !== id) continue
        if (parsed.ok) {
          finish(resolve, parsed.result ?? {})
        } else {
          const msg = parsed.error?.message || `Android capability ${method} failed`
          finish(reject, new Error(msg))
        }
        return
      }
    })
    socket.once('close', () => {
      if (!settled) {
        finish(reject, new Error(`Android capability socket closed before ${method} response`))
      }
    })
  })
}

async function runNativeImageOp(inputBuffer, options) {
  const override = globalThis[SHARP_BACKEND_OVERRIDE]
  if (typeof override === 'function') {
    return await override(inputBuffer, options)
  }

  const scratch = resolveScratchDir()
  const token = randomUUID()
  const inputPath = path.join(scratch, `dsh-img-in-${token}.bin`)
  const outputPath =
    options.mode === 'jpeg' || options.mode === 'webp'
      ? path.join(scratch, `dsh-img-out-${token}.${options.mode}`)
      : undefined

  fs.writeFileSync(inputPath, inputBuffer, { mode: 0o600 })
  try {
    const result = await callCapabilitySocket('image.process', {
      inputPath,
      mode: options.mode,
      ...(outputPath !== undefined ? { outputPath } : {}),
      rotate: Boolean(options.rotate),
      orientation: options.orientation ?? 1,
      ...(options.resizeWidth !== undefined ? { resizeWidth: options.resizeWidth } : {}),
      ...(options.resizeHeight !== undefined ? { resizeHeight: options.resizeHeight } : {}),
      withoutEnlargement: options.withoutEnlargement !== false,
      quality: options.quality ?? 85,
    })

    if (outputPath !== undefined) {
      const data = fs.readFileSync(outputPath)
      return {
        data,
        info: {
          format: options.mode,
          width: Number(result.width),
          height: Number(result.height),
          size: data.byteLength,
          channels: options.mode === 'webp' && result.hasAlpha ? 4 : 3,
        },
      }
    }
    return {
      data: Buffer.alloc(0),
      info: {
        format: 'raw',
        width: Number(result.width),
        height: Number(result.height),
        size: 0,
        channels: result.hasAlpha ? 4 : 3,
      },
    }
  } finally {
    fs.rmSync(inputPath, { force: true })
    if (outputPath !== undefined) fs.rmSync(outputPath, { force: true })
  }
}

class AndroidSharpInstance {
  constructor(inputBuffer, state = {}) {
    this._buffer = inputBuffer
    this._state = {
      rotate: false,
      resizeWidth: undefined,
      resizeHeight: undefined,
      withoutEnlargement: true,
      outputFormat: null, // 'raw' | 'jpeg' | 'webp'
      quality: 85,
      ...state,
    }
  }

  clone() {
    return new AndroidSharpInstance(this._buffer, { ...this._state })
  }

  async metadata() {
    return parseImageHeader(this._buffer)
  }

  rotate() {
    this._state.rotate = true
    return this
  }

  toColourspace() {
    return this
  }

  resize(widthOrOptions, height, opts) {
    if (typeof widthOrOptions === 'object' && widthOrOptions !== null) {
      if (typeof widthOrOptions.width === 'number') this._state.resizeWidth = Math.max(1, Math.floor(widthOrOptions.width))
      if (typeof widthOrOptions.height === 'number') this._state.resizeHeight = Math.max(1, Math.floor(widthOrOptions.height))
      if (typeof widthOrOptions.withoutEnlargement === 'boolean') {
        this._state.withoutEnlargement = widthOrOptions.withoutEnlargement
      }
    } else {
      if (typeof widthOrOptions === 'number') this._state.resizeWidth = Math.max(1, Math.floor(widthOrOptions))
      if (typeof height === 'number') this._state.resizeHeight = Math.max(1, Math.floor(height))
      if (typeof opts?.withoutEnlargement === 'boolean') {
        this._state.withoutEnlargement = opts.withoutEnlargement
      }
    }
    return this
  }

  raw() {
    this._state.outputFormat = 'raw'
    return this
  }

  jpeg(options = {}) {
    this._state.outputFormat = 'jpeg'
    if (typeof options.quality === 'number') this._state.quality = Math.max(1, Math.min(100, Math.round(options.quality)))
    return this
  }

  webp(options = {}) {
    this._state.outputFormat = 'webp'
    if (typeof options.quality === 'number') this._state.quality = Math.max(1, Math.min(100, Math.round(options.quality)))
    return this
  }

  async toBuffer(options) {
    const header = parseImageHeader(this._buffer)
    const mode = this._state.outputFormat === 'jpeg' || this._state.outputFormat === 'webp'
      ? this._state.outputFormat
      : 'decode'

    const result = await runNativeImageOp(this._buffer, {
      mode,
      rotate: this._state.rotate,
      orientation: header.orientation ?? 1,
      resizeWidth: this._state.resizeWidth,
      resizeHeight: this._state.resizeHeight,
      withoutEnlargement: this._state.withoutEnlargement,
      quality: this._state.quality,
    })

    if (options && options.resolveWithObject === true) {
      return result
    }
    return result.data
  }
}

export function createAndroidSharp() {
  function sharp(input) {
    return new AndroidSharpInstance(toBuffer(input))
  }
  sharp.cache = () => ({})
  sharp.concurrency = () => 1
  sharp.simd = () => false
  sharp.versions = { vips: 'android-bitmap', sharp: '0.0.0-android-shim' }
  sharp.default = sharp
  return sharp
}

export const androidSharp = createAndroidSharp()
export default androidSharp
