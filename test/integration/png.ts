import fs from 'node:fs'
import zlib from 'node:zlib'

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let value = n
    for (let k = 0; k < 8; k += 1) value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[n] = value >>> 0
  }
  return table
})()

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

export interface PngInfo {
  width: number
  height: number
  bytes: number
  bitDepth: number
  colorType: number
  idatBytes: number
}

/**
 * Minimal native PNG structural validator. It checks the signature, every
 * chunk boundary and CRC, IHDR dimensions/fields, IDAT compression stream,
 * IEND and absence of trailing bytes. It deliberately does not depend on an
 * image library so the dependency-free summary job can use it.
 */
export function validatePngFile(file: string, label = file): PngInfo {
  if (!fs.existsSync(file)) throw new Error(`${label}: PNG screenshot is missing`)
  const stat = fs.lstatSync(file)
  if (!stat.isFile()) throw new Error(`${label}: PNG screenshot is not a regular file`)
  const bytes = fs.readFileSync(file)
  if (bytes.length === 0) throw new Error(`${label}: PNG screenshot is empty`)
  if (bytes.length < SIGNATURE.length || !bytes.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error(`${label}: invalid PNG signature`)
  }
  let offset = 8
  let ihdr: { width: number; height: number; bitDepth: number; colorType: number } | undefined
  let ended = false
  const idat: Buffer[] = []
  let chunks = 0
  while (offset < bytes.length) {
    if (ended) throw new Error(`${label}: trailing bytes after PNG IEND`)
    if (offset + 12 > bytes.length) throw new Error(`${label}: truncated PNG chunk header`)
    const length = bytes.readUInt32BE(offset)
    if (length > bytes.length - offset - 12) throw new Error(`${label}: truncated PNG chunk data`)
    const typeBuffer = bytes.subarray(offset + 4, offset + 8)
    const type = typeBuffer.toString('ascii')
    if (!/^[A-Za-z]{4}$/.test(type)) throw new Error(`${label}: invalid PNG chunk type`)
    const data = bytes.subarray(offset + 8, offset + 8 + length)
    const expectedCrc = bytes.readUInt32BE(offset + 8 + length)
    const actualCrc = crc32(Buffer.concat([typeBuffer, data]))
    if (actualCrc !== expectedCrc) throw new Error(`${label}: PNG chunk CRC mismatch in ${type}`)
    chunks += 1
    if (chunks === 1 && type !== 'IHDR') throw new Error(`${label}: PNG does not start with IHDR`)
    if (type === 'IHDR') {
      if (ihdr) throw new Error(`${label}: duplicate PNG IHDR chunk`)
      if (length !== 13) throw new Error(`${label}: invalid PNG IHDR length`)
      const width = data.readUInt32BE(0)
      const height = data.readUInt32BE(4)
      const bitDepth = data[8] ?? 0
      const colorType = data[9] ?? 255
      if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) {
        throw new Error(`${label}: PNG dimensions are invalid (${width}x${height})`)
      }
      if (![1, 2, 4, 8, 16].includes(bitDepth)) throw new Error(`${label}: invalid PNG bit depth ${bitDepth}`)
      if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error(`${label}: invalid PNG color type ${colorType}`)
      if ((data[10] ?? 255) !== 0 || (data[11] ?? 255) !== 0 || ![0, 1].includes(data[12] ?? 255)) {
        throw new Error(`${label}: invalid PNG compression, filter or interlace method`)
      }
      ihdr = { width, height, bitDepth, colorType }
    } else if (type === 'IDAT') {
      if (!ihdr) throw new Error(`${label}: PNG IDAT appears before IHDR`)
      idat.push(Buffer.from(data))
    } else if (type === 'IEND') {
      if (length !== 0) throw new Error(`${label}: PNG IEND chunk is not empty`)
      if (idat.length === 0) throw new Error(`${label}: PNG has no IDAT image data`)
      ended = true
    }
    offset += 12 + length
  }
  if (!ihdr) throw new Error(`${label}: PNG IHDR is missing`)
  if (!ended) throw new Error(`${label}: truncated PNG (IEND is missing)`)
  if (offset !== bytes.length) throw new Error(`${label}: trailing PNG data after IEND`)
  const compressed = Buffer.concat(idat)
  if (compressed.length === 0) throw new Error(`${label}: PNG IDAT image data is empty`)
  try {
    const inflated = zlib.inflateSync(compressed)
    if (inflated.length === 0) throw new Error('empty image stream')
  } catch (error) {
    throw new Error(`${label}: PNG IDAT image data is invalid (${error instanceof Error ? error.message : String(error)})`)
  }
  return {
    width: ihdr.width,
    height: ihdr.height,
    bytes: bytes.length,
    bitDepth: ihdr.bitDepth,
    colorType: ihdr.colorType,
    idatBytes: compressed.length,
  }
}
