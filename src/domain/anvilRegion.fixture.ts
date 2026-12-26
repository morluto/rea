import { deflateSync } from "node:zlib";

const SECTOR = 4096;

export interface AnvilFixtureChunk {
  readonly x: number;
  readonly z: number;
  readonly sector: number;
  readonly sectors?: number;
  readonly timestamp?: number;
  readonly type?: number;
  readonly payload?: Buffer;
  readonly length?: number;
}

export const ANVIL_TIMESTAMP = 1_700_000_000;
export const ANVIL_NBT = Buffer.from([0x0a, 0x00, 0x00, 0x00]);
export const ANVIL_ZLIB = deflateSync(ANVIL_NBT);

export const anvilRegionFixture = (
  chunks: readonly AnvilFixtureChunk[],
  sectors = Math.max(
    2,
    ...chunks.map((chunk) => chunk.sector + (chunk.sectors ?? 1)),
  ),
): Buffer => {
  const bytes = Buffer.alloc(sectors * SECTOR);
  for (const chunk of chunks) {
    const index = (chunk.z * 32 + chunk.x) * 4;
    const payload = chunk.payload ?? ANVIL_ZLIB;
    bytes.writeUInt32BE(chunk.sector * 256 + (chunk.sectors ?? 1), index);
    bytes.writeUInt32BE(chunk.timestamp ?? ANVIL_TIMESTAMP, SECTOR + index);
    const start = chunk.sector * SECTOR;
    if (start >= bytes.length) continue;
    bytes.writeUInt32BE(chunk.length ?? payload.length + 1, start);
    bytes.writeUInt8(chunk.type ?? 2, start + 4);
    payload.copy(bytes, start + 5);
  }
  return bytes;
};
