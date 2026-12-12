import { inflateRawSync } from 'node:zlib'

/**
 * A zip's entries by name. A 3MF is a zip. Rather than pull in a zip library for a few
 * assertions, the central directory is walked directly and each entry is read: a stored
 * one as it is, a deflated one inflated with zlib from node's own standard library. It
 * reads no zip64 or encrypted entry.
 */
export function zipEntries(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>()
  // End of central directory: scan back for its signature.
  let eocd = buffer.length - 22
  while (eocd >= 0 && buffer.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1
  if (eocd < 0) throw new Error('the download is not a zip')

  let offset = buffer.readUInt32LE(eocd + 16)
  const count = buffer.readUInt16LE(eocd + 10)
  for (let i = 0; i < count; i += 1) {
    const method = buffer.readUInt16LE(offset + 10)
    const compressed = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const local = buffer.readUInt32LE(offset + 42)
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)

    const localName = buffer.readUInt16LE(local + 26)
    const localExtra = buffer.readUInt16LE(local + 28)
    const start = local + 30 + localName + localExtra
    const raw = buffer.subarray(start, start + compressed)
    entries.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw))

    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}
