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
  readonly partitions?: readonly Uint8Array[];
  readonly offsets?: readonly number[];
  readonly padding?: number;
  readonly declaredLength?: number;
  readonly corruptCrc?: boolean;
  readonly trailingBytes?: Uint8Array;
}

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

export interface OpenWrtTrxV2Options {
  readonly pageAlign?: boolean;
}

export const buildOpenWrtTrxV2Image = (
  files: readonly Uint8Array[],
  options: OpenWrtTrxV2Options = {},
): Buffer => {
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let length = TRX_V2_HEADER_BYTES;
  for (const file of files) {
    offsets.push(length);
    const rounded = Buffer.alloc(Math.ceil(file.byteLength / 4) * 4);
    rounded.set(file);
    parts.push(rounded);
    length += rounded.length;
  }
  const page = 0x1000;
  const padding =
    options.pageAlign === false ? 0 : (page - (length % page)) % page;
  const image = Buffer.concat([
    Buffer.alloc(TRX_V2_HEADER_BYTES),
    ...parts,
    Buffer.alloc(padding),
  ]);
  image.writeUInt32LE(TRX_MAGIC, 0);
  image.writeUInt32LE(image.length, 4);
  image.writeUInt32LE(2 << 16, 12);
  for (let slot = 0; slot < 4; slot += 1)
    image.writeUInt32LE(offsets[slot] ?? 0, 16 + slot * 4);
  const binHeader = offsets[3] ?? 0;
  const masked = Buffer.from(image);
  masked.fill(0xff, binHeader + 22, Math.min(binHeader + 30, masked.length));
  image.writeUInt32LE(openWrtCrc32buf(masked.subarray(TRX_CRC_START)), 8);
  return image;
};
