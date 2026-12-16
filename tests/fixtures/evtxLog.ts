import { crc32 } from "node:zlib";

const CHUNK_BYTES = 65_536;
const CHUNK_HEADER_BYTES = 512;
const HEADER_BLOCK_BYTES = 4096;
/** Smallest record envelope: 24-byte header, no XML, 4-byte size trailer. */
const RECORD_BYTES = 28;
const RECORDS_PER_CHUNK = Math.floor(
  (CHUNK_BYTES - CHUNK_HEADER_BYTES) / RECORD_BYTES,
);

/** Fixture file-header checksum over its first 120 bytes. */
export const evtxFileHeaderChecksum = (bytes: Buffer): number =>
  crc32(bytes.subarray(0, 0x78));

/** Fixture chunk header checksum, excluding bytes 0x78 through 0x7f. */
export const evtxChunkChecksum = (bytes: Buffer): number =>
  crc32(
    Buffer.concat([
      bytes.subarray(0, 0x78),
      bytes.subarray(0x80, CHUNK_HEADER_BYTES),
    ]),
  );

/**
 * An EVTX 3.2 file shaped like a `wevtutil epl` export: a 4 KiB header block,
 * signed chunks holding records 1..`records` in file order, then any spare
 * slots the caller appends after the declared chunks.
 */
export const evtxLog = (
  records: number,
  spareSlots: readonly Buffer[] = [],
): Buffer => {
  const chunks: Buffer[] = [];
  for (let first = 1; first <= records; first += RECORDS_PER_CHUNK) {
    const last = Math.min(records, first + RECORDS_PER_CHUNK - 1);
    const chunk = Buffer.alloc(CHUNK_BYTES);
    chunk.write("ElfChnk\0", 0, "latin1");
    chunk.writeBigUInt64LE(BigInt(first), 0x18);
    chunk.writeBigUInt64LE(BigInt(last), 0x20);
    let cursor = CHUNK_HEADER_BYTES;
    for (let id = first; id <= last; id += 1) {
      chunk.writeUInt32LE(0x2a2a, cursor);
      chunk.writeUInt32LE(RECORD_BYTES, cursor + 4);
      chunk.writeBigUInt64LE(BigInt(id), cursor + 8);
      chunk.writeUInt32LE(RECORD_BYTES, cursor + RECORD_BYTES - 4);
      chunk.writeUInt32LE(cursor, 0x2c);
      cursor += RECORD_BYTES;
    }
    chunk.writeUInt32LE(cursor, 0x30);
    chunk.writeUInt32LE(evtxChunkChecksum(chunk), 0x7c);
    chunks.push(chunk);
  }
  const header = Buffer.alloc(HEADER_BLOCK_BYTES);
  header.write("ElfFile\0", 0, "latin1");
  header.writeBigInt64LE(BigInt(chunks.length - 1), 0x10);
  header.writeBigUInt64LE(BigInt(records + 1), 0x18);
  header.writeUInt32LE(128, 0x20);
  header.writeUInt16LE(2, 0x24);
  header.writeUInt16LE(3, 0x26);
  header.writeUInt16LE(HEADER_BLOCK_BYTES, 0x28);
  header.writeUInt16LE(chunks.length, 0x2a);
  header.writeUInt32LE(evtxFileHeaderChecksum(header), 0x7c);
  return Buffer.concat([header, ...chunks, ...spareSlots]);
};
