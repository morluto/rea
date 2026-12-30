import { crc32 } from "node:zlib";

import {
  BEKEN_RBL_HEADER_CRC_OFFSET,
  BEKEN_RBL_HEADER_SIZE,
  BEKEN_RBL_MAGIC_BYTES,
  fnv1a32,
} from "./bekenRbl.js";

export interface BekenRblImageFixture {
  readonly magic?: Uint8Array;
  readonly algo?: number;
  readonly encryptionId?: number;
  readonly compressionId?: number;
  readonly unknownAlgoBits?: number;
  readonly timestamp?: number;
  readonly name?: string | Uint8Array;
  readonly version?: string | Uint8Array;
  readonly sn?: string | Uint8Array;
  readonly payload?: Uint8Array;
  readonly rawSize?: number;
  readonly packageSize?: number;
  readonly payloadCrc32?: number;
  readonly rawHash?: number;
  readonly headerCrc32?: number;
  readonly trailing?: Uint8Array;
}

const writeFixedField = (
  target: Buffer,
  offset: number,
  length: number,
  value: string | Uint8Array,
): void => {
  const bytes =
    typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  target.fill(0, offset, offset + length);
  bytes.copy(target, offset, 0, Math.min(length, bytes.byteLength));
};

export const buildBekenRblImage = (
  fixture: BekenRblImageFixture = {},
): Buffer => {
  const payload = Buffer.from(
    fixture.payload ??
      Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80]),
  );
  const encryptionId = fixture.encryptionId ?? 0;
  const compressionId = fixture.compressionId ?? 0;
  const unknownAlgoBits = fixture.unknownAlgoBits ?? 0;
  const algo =
    fixture.algo !== undefined
      ? fixture.algo >>> 0
      : (((unknownAlgoBits & 0xffff) << 16) |
          ((compressionId & 0xff) << 8) |
          (encryptionId & 0xff)) >>>
        0;
  const rawSize = fixture.rawSize ?? payload.byteLength;
  const packageSize = fixture.packageSize ?? payload.byteLength;
  const payloadCrc32 =
    fixture.payloadCrc32 !== undefined
      ? fixture.payloadCrc32 >>> 0
      : crc32(payload) >>> 0;
  const rawHash =
    fixture.rawHash !== undefined
      ? fixture.rawHash >>> 0
      : fnv1a32(payload.subarray(0, Math.min(rawSize, payload.byteLength)));

  const header = Buffer.alloc(BEKEN_RBL_HEADER_SIZE);
  const magic = Buffer.from(fixture.magic ?? BEKEN_RBL_MAGIC_BYTES);
  magic.copy(header, 0, 0, Math.min(4, magic.byteLength));
  header.writeUInt32LE(algo, 0x04);
  header.writeUInt32LE((fixture.timestamp ?? 1_700_000_000) >>> 0, 0x08);
  writeFixedField(header, 0x0c, 16, fixture.name ?? "app");
  writeFixedField(header, 0x1c, 24, fixture.version ?? "1.00");
  writeFixedField(header, 0x34, 24, fixture.sn ?? "0".repeat(23));
  header.writeUInt32LE(payloadCrc32, 0x4c);
  header.writeUInt32LE(rawHash, 0x50);
  header.writeUInt32LE(rawSize >>> 0, 0x54);
  header.writeUInt32LE(packageSize >>> 0, 0x58);
  const headerCrc32 =
    fixture.headerCrc32 !== undefined
      ? fixture.headerCrc32 >>> 0
      : crc32(header.subarray(0, BEKEN_RBL_HEADER_CRC_OFFSET)) >>> 0;
  header.writeUInt32LE(headerCrc32, 0x5c);

  return Buffer.concat([header, payload, Buffer.from(fixture.trailing ?? [])]);
};
