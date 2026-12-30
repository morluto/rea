import { REGF_BASE_BLOCK_BYTES, regfBaseChecksum } from "./regfHive.js";

export interface RegfFixtureCell {
  readonly size: number;
  readonly allocated?: boolean;
  readonly rawSize?: number;
}

export interface RegfFixtureBin {
  readonly size?: number;
  readonly cells?: readonly RegfFixtureCell[];
  readonly signature?: string;
  readonly binOffset?: number;
}

export interface RegfFixtureOptions {
  readonly bins?: readonly RegfFixtureBin[];
  readonly primary?: number;
  readonly secondary?: number;
  readonly major?: number;
  readonly minor?: number;
  readonly fileType?: number;
  readonly checksum?: number;
  readonly rootCell?: number;
  readonly binsSize?: number;
  readonly trailing?: number;
  readonly trailingFill?: number;
  readonly truncateTo?: number;
  readonly name?: string;
  readonly filetime?: bigint;
}

export const REGF_FIXTURE_FILETIME = 133_000_000_000_000_000n;
export const REGF_FIXTURE_NAME = "\\??\\C:\\Windows\\SOFTWARE";
const BIN_BYTES = 4096;
const BIN_HEADER_BYTES = 32;

const defaultBin = (): RegfFixtureBin => ({
  cells: [
    { size: 64, allocated: true },
    { size: BIN_BYTES - BIN_HEADER_BYTES - 64 },
  ],
});

const bin = (
  spec: RegfFixtureBin,
  offsetInBins: number,
): { readonly bytes: Buffer; readonly size: number } => {
  const size = spec.size ?? BIN_BYTES;
  const bytes = Buffer.alloc(size);
  bytes.write(spec.signature ?? "hbin", 0, "latin1");
  bytes.writeUInt32LE(spec.binOffset ?? offsetInBins, 4);
  bytes.writeUInt32LE(size, 8);
  let cursor = BIN_HEADER_BYTES;
  for (const cell of spec.cells ?? defaultBin().cells!) {
    if (cursor + 4 > size) break;
    const stored = cell.allocated === true ? -cell.size : cell.size;
    bytes.writeInt32LE(cell.rawSize ?? stored, cursor);
    cursor += cell.size;
  }
  return { bytes, size };
};

export const regfHiveFixture = (options: RegfFixtureOptions = {}): Buffer => {
  const specs = options.bins ?? [defaultBin()];
  const bins: Buffer[] = [];
  let offsetInBins = 0;
  for (const spec of specs) {
    const built = bin(spec, offsetInBins);
    bins.push(built.bytes);
    offsetInBins += built.size;
  }
  const base = Buffer.alloc(REGF_BASE_BLOCK_BYTES);
  base.write("regf", 0, "latin1");
  base.writeUInt32LE(options.primary ?? 7, 4);
  base.writeUInt32LE(options.secondary ?? options.primary ?? 7, 8);
  base.writeBigUInt64LE(options.filetime ?? REGF_FIXTURE_FILETIME, 12);
  base.writeUInt32LE(options.major ?? 1, 20);
  base.writeUInt32LE(options.minor ?? 5, 24);
  base.writeUInt32LE(options.fileType ?? 0, 28);
  base.writeUInt32LE(1, 32);
  base.writeUInt32LE(options.rootCell ?? 32, 36);
  base.writeUInt32LE(options.binsSize ?? offsetInBins, 40);
  base.write(options.name ?? REGF_FIXTURE_NAME, 48, "utf16le");
  base.writeUInt32LE(options.checksum ?? regfBaseChecksum(base), 508);
  const file = Buffer.concat([
    base,
    ...bins,
    Buffer.alloc(options.trailing ?? 0, options.trailingFill ?? 0xaa),
  ]);
  return options.truncateTo === undefined
    ? file
    : file.subarray(0, options.truncateTo);
};
