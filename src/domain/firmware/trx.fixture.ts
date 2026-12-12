import { crc32 } from "node:zlib";

import {
  TRX_CRC_START,
  TRX_MAGIC,
  TRX_V1_HEADER_BYTES,
  TRX_V2_HEADER_BYTES,
  trxStoredCrc32,
} from "./trx.js";

export interface TrxImageFixture {
  readonly version?: number;
  readonly flags?: number;
  /** Partitions laid out back to back after the header, in slot order. */
  readonly partitions?: readonly Uint8Array[];
  /** Replace the computed offset slots, for malformed layouts. */
  readonly offsets?: readonly number[];
  /** Zero-filled bytes appended inside `len`, as `trx -a` alignment writes. */
  readonly padding?: number;
  /** Replace the computed `len`. */
  readonly declaredLength?: number;
  readonly corruptCrc?: boolean;
  /** Bytes after `len`, outside the CRC. */
  readonly trailingBytes?: Uint8Array;
}

/**
 * Build a TRX image the way OpenWrt's `trx` tool lays one out: the header,
 * then each partition at the offset its slot declares, then optional zero
 * padding, with `crc32` over `[12, len)` stored without the final inversion.
 */
export const buildTrxImage = (fixture: TrxImageFixture = {}): Buffer => {
  const version = fixture.version ?? 1;
  const headerSize = version === 2 ? TRX_V2_HEADER_BYTES : TRX_V1_HEADER_BYTES;
  const slots = (headerSize - 16) / 4;
  const partitions = fixture.partitions ?? [
    Buffer.from("loader"),
    Buffer.from("kernel"),
    Buffer.from("rootfs"),
  ];
  const computedOffsets: number[] = [];
  let cursor = headerSize;
  for (const partition of partitions) {
    computedOffsets.push(cursor);
    cursor += partition.byteLength;
  }
  const offsets = fixture.offsets ?? computedOffsets;
  const body = Buffer.concat([
    ...partitions.map((partition) => Buffer.from(partition)),
    Buffer.alloc(fixture.padding ?? 0),
  ]);
  const header = Buffer.alloc(headerSize);
  header.writeUInt32LE(TRX_MAGIC, 0);
  header.writeUInt32LE(fixture.declaredLength ?? headerSize + body.length, 4);
  header.writeUInt16LE(fixture.flags ?? 0, 12);
  header.writeUInt16LE(version, 14);
  for (let slot = 0; slot < slots; slot += 1)
    header.writeUInt32LE(offsets[slot] ?? 0, 16 + slot * 4);
  const image = Buffer.concat([header, body]);
  const covered = image.subarray(
    TRX_CRC_START,
    Math.min(image.length, fixture.declaredLength ?? image.length),
  );
  const stored = trxStoredCrc32(crc32(covered));
  image.writeUInt32LE(
    fixture.corruptCrc === true ? (stored ^ 1) >>> 0 : stored,
    8,
  );
  return Buffer.concat([image, Buffer.from(fixture.trailingBytes ?? [])]);
};

/**
 * Oracle: `crc32buf` in OpenWrt's `firmware-utils/src/trx.c`, transcribed
 * bit by bit. It starts from 0xffffffff, shifts right through the reflected
 * polynomial 0xedb88320 and returns the register without the final XOR.
 */
export const openWrtCrc32buf = (bytes: Uint8Array): number => {
  let register = 0xffff_ffff;
  for (const byte of bytes) {
    register ^= byte;
    for (let bit = 0; bit < 8; bit += 1)
      register =
        (register & 1) === 1 ? (register >>> 1) ^ 0xedb8_8320 : register >>> 1;
  }
  return register >>> 0;
};
