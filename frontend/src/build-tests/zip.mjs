/**
 * Minimal ZIP reader (stored + deflate entries) for the build regression
 * tests. Sentry's uploaded chunks are gzip-wrapped ZIPs; Node's zlib covers
 * the deflate layer, so no third-party archive dependency is needed.
 */
import zlib from 'node:zlib';

const LOCAL_FILE_HEADER = 0x04034b50; // "PK\x03\x04"

export function readZipEntries(buffer) {
  // Sentry prefixes each chunk with an 8-byte "SYSB" container header.
  let offset =
    buffer.readUInt32LE(0) === LOCAL_FILE_HEADER
      ? 0
      : buffer.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  if (offset < 0) throw new Error('No ZIP entries found in received chunk');

  const entries = {};
  while (offset + 4 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== LOCAL_FILE_HEADER) break;
    const method = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const dataStart = offset + 30 + nameLength + extraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    entries[name] = method === 8 ? zlib.inflateRawSync(raw) : raw;
    offset = dataStart + compressedSize;
  }
  return entries;
}
