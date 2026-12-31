import { crc32 } from "node:zlib";

export const GBL_TAG = {
  bootloader: 0xf509_09f5,
  application: 0xf40a_0af4,
  metadata: 0xf608_08f6,
  program: 0xfe01_01fe,
  eraseProgram: 0xfd03_03fd,
  programLzma: 0xfd07_07fd,
  deltaLz4: 0xf80b_0bf8,
  secureElementUpgrade: 0x5ea6_17eb,
  encryptionInit: 0xfa06_06fa,
  encryptedData: 0xf907_07f9,
  signature: 0xf70a_0af7,
} as const;

export interface GblTagFixture {
  readonly id: number;
  readonly words?: readonly number[];
  readonly data?: Uint8Array | readonly number[];
  readonly declaredLength?: number;
}

export interface GblFixture {
  readonly version?: number;
  readonly type?: number;
  readonly tags?: readonly GblTagFixture[];
  readonly crc?: number;
  readonly trailing?: readonly number[];
}

const words = (values: readonly number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value, index * 4));
  return bytes;
};

const tagBytes = (tag: GblTagFixture): Buffer => {
  const body = Buffer.concat([
    words(tag.words ?? []),
    Buffer.from(tag.data ?? []),
  ]);
  return Buffer.concat([
    words([tag.id, tag.declaredLength ?? body.length]),
    body,
  ]);
};

export const gblFile = (fixture: GblFixture = {}): Buffer => {
  const signed = Buffer.concat([
    tagBytes({
      id: 0x03a6_17eb,
      words: [fixture.version ?? 0x0300_0000, fixture.type ?? 0],
    }),
    ...(fixture.tags ?? []).map(tagBytes),
    words([0xfc04_04fc, 4]),
  ]);
  return Buffer.concat([
    signed,
    words([fixture.crc ?? crc32(signed)]),
    Buffer.from(fixture.trailing ?? []),
  ]);
};
