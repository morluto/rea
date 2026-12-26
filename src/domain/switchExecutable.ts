import { BinaryReader } from "./binaryContainer.js";
import type { NsoSegmentCompression } from "./formatMetadata/packageAndGameMetadata.js";
import { ParseFailureError, type ParseFailure } from "./parseFailure.js";
import { err, ok, type Result } from "./result.js";

export const NSO_HEADER_SIZE = 0x100;
export const NRO_HEADER_SIZE = 0x80;
export const NRO_ASSET_HEADER_SIZE = 0x38;
const NRO_MAGIC_OFFSET = 0x10;

export const SWITCH_SEGMENT_NAMES = ["text", "rodata", "data"] as const;
export type SwitchSegmentName = (typeof SWITCH_SEGMENT_NAMES)[number];

const NSO_KNOWN_FLAGS = 0xbf;
const NRO_KNOWN_FLAGS = 0x03;
const NSO_USE_ZBIC_COMPRESSION = 0x80;
const NSO_RESERVED_HEADER_RANGES = [
  { offset: 0x08, size: 4 },
  { offset: 0x6c, size: 28 },
] as const;
const NRO_RESERVED_HEADER_RANGES = [{ offset: 0x64, size: 4 }] as const;

const fail = (failure: ParseFailure): Result<never, ParseFailureError> =>
  err(new ParseFailureError(failure));

export interface SwitchExtent {
  readonly offset: number;
  readonly size: number;
}

export interface NsoSegment {
  readonly name: SwitchSegmentName;
  readonly fileOffset: number;
  readonly memoryOffset: number;
  readonly size: number;
  readonly fileSize: number;
  readonly compression: NsoSegmentCompression;
  readonly hashChecked: boolean;
  readonly sha256: string;
  readonly truncated: boolean;
}

interface SwitchModuleHeader<Segment> {
  readonly version: number;
  readonly flags: number;
  readonly moduleId: string;
  readonly bssSize: number;
  readonly embedded: SwitchExtent;
  readonly dynstr: SwitchExtent;
  readonly dynsym: SwitchExtent;
  readonly nonzeroReservedHeaderRanges: readonly SwitchExtent[];
  readonly segments: readonly Segment[];
}

export interface NsoHeader extends SwitchModuleHeader<NsoSegment> {
  readonly format: "nso";
  readonly unknownFlags: number;
  readonly moduleName: SwitchExtent;
}

export interface NroSegment {
  readonly name: SwitchSegmentName;
  readonly fileOffset: number;
  readonly size: number;
  readonly truncated: boolean;
}

export interface NroHeader extends SwitchModuleHeader<NroSegment> {
  readonly format: "nro";
  readonly unknownFlags: number;
  readonly additionalHeaderOffset: number;
  readonly size: number;
  readonly mod0Offset: number;
}

export type SwitchAssetName = "icon" | "nacp" | "romfs";

export interface NroAsset {
  readonly name: SwitchAssetName;
  readonly fileOffset: number;
  readonly size: number;
  readonly truncated: boolean;
}

export interface NroAssetSection {
  readonly offset: number;
  readonly version: number;
  readonly assets: readonly NroAsset[];
  readonly rejected: readonly string[];
}

const ascii = (bytes: Buffer, offset: number, magic: string): boolean =>
  bytes.length >= offset + magic.length &&
  bytes.toString("latin1", offset, offset + magic.length) === magic;

const magicOrCutBeforeLastByte = (
  bytes: Buffer,
  fileSize: number,
  offset: number,
  magic: string,
): boolean =>
  ascii(bytes, offset, magic) ||
  (fileSize === offset + magic.length - 1 &&
    bytes.length === fileSize &&
    ascii(bytes, offset, magic.slice(0, -1)));

export const hasNsoMagic = (prefix: Buffer, fileSize: number): boolean =>
  magicOrCutBeforeLastByte(prefix, fileSize, 0, "NSO0");

export const hasNroMagic = (prefix: Buffer, fileSize: number): boolean =>
  magicOrCutBeforeLastByte(prefix, fileSize, NRO_MAGIC_OFFSET, "NRO0");

const readSwitchHeader = (
  bytes: Buffer,
  fileSize: number,
  format: "nso" | "nro",
): Result<BinaryReader, ParseFailureError> => {
  const label = format.toUpperCase();
  if (
    !(format === "nso"
      ? hasNsoMagic(bytes, fileSize)
      : hasNroMagic(bytes, fileSize))
  )
    return fail({
      kind: "malformed",
      format,
      detail: `${label} magic ${label}0 is missing`,
      offset: format === "nso" ? 0 : NRO_MAGIC_OFFSET,
      field: "magic",
    });
  const requiredBytes = format === "nso" ? NSO_HEADER_SIZE : NRO_HEADER_SIZE;
  if (bytes.length < requiredBytes || fileSize < requiredBytes) {
    const availableBytes = Math.min(bytes.length, fileSize);
    return fail({
      kind: "truncated",
      format,
      detail: `${label} header is truncated: ${String(availableBytes)} of ${String(requiredBytes)} bytes`,
      offset: 0,
      field: "header",
      extent: { availableBytes, requiredBytes },
    });
  }
  return ok(new BinaryReader(bytes, true, format));
};

const extent = (reader: BinaryReader, at: number): SwitchExtent => ({
  offset: reader.u32(at),
  size: reader.u32(at + 4),
});

const nonzeroRanges = (
  reader: BinaryReader,
  ranges: readonly SwitchExtent[],
): readonly SwitchExtent[] =>
  ranges.filter(({ offset, size }) =>
    reader
      .range(offset, size, "reserved header range")
      .some((byte) => byte !== 0),
  );

export const parseNsoHeader = (
  bytes: Buffer,
  fileSize: number,
): Result<NsoHeader, ParseFailureError> => {
  const header = readSwitchHeader(bytes, fileSize, "nso");
  if (!header.ok) return header;
  const reader = header.value;
  const flags = reader.u32(0x0c);
  const segments = SWITCH_SEGMENT_NAMES.map((name, index): NsoSegment => {
    const at = 0x10 + index * 0x10;
    const compressed = (flags & (1 << index)) !== 0;
    const compression = !compressed
      ? "none"
      : (flags & NSO_USE_ZBIC_COMPRESSION) !== 0
        ? "zbic"
        : "lz4";
    const size = reader.u32(at + 8);
    const fileOffset = reader.u32(at);
    const stored = compression === "none" ? size : reader.u32(0x60 + index * 4);
    return {
      name,
      fileOffset,
      memoryOffset: reader.u32(at + 4),
      size,
      fileSize: stored,
      compression,
      hashChecked: (flags & (1 << (index + 3))) !== 0,
      sha256: bytes.toString("hex", 0xa0 + index * 0x20, 0xc0 + index * 0x20),
      truncated: fileOffset + stored > fileSize,
    };
  });
  for (const [index, segment] of segments.entries())
    if (segment.fileOffset < NSO_HEADER_SIZE && segment.fileSize > 0)
      return fail({
        kind: "malformed",
        format: "nso",
        detail: `NSO ${segment.name} segment offset ${String(segment.fileOffset)} overlaps the header`,
        offset: 0x10 + index * 0x10,
        field: `${segment.name}_segment.file_offset`,
      });
  return ok({
    format: "nso",
    version: reader.u32(0x04),
    flags,
    unknownFlags: (flags & ~NSO_KNOWN_FLAGS) >>> 0,
    nonzeroReservedHeaderRanges: nonzeroRanges(
      reader,
      NSO_RESERVED_HEADER_RANGES,
    ),
    moduleName: { offset: reader.u32(0x1c), size: reader.u32(0x2c) },
    moduleId: bytes.toString("hex", 0x40, 0x60),
    bssSize: reader.u32(0x3c),
    embedded: extent(reader, 0x88),
    dynstr: extent(reader, 0x90),
    dynsym: extent(reader, 0x98),
    segments,
  });
};

export const SWITCH_TEXT_PREFIX_SIZE = 8;
const MOD0_MAGIC = "MOD0";

export const parseTextMod0Offset = (textPrefix: Buffer): number | null =>
  textPrefix.length < SWITCH_TEXT_PREFIX_SIZE
    ? null
    : new BinaryReader(textPrefix, true, "nso").u32(4);

export const nroMod0MagicExtent = (
  header: NroHeader,
  fileSize: number,
): SwitchExtent | undefined =>
  header.mod0Offset + MOD0_MAGIC.length <= fileSize
    ? { offset: header.mod0Offset, size: MOD0_MAGIC.length }
    : undefined;

export const hasMod0Magic = (bytes: Buffer): boolean =>
  ascii(bytes, 0, MOD0_MAGIC);

const nroFileRange = <Name extends SwitchSegmentName | SwitchAssetName>(
  name: Name,
  fileOffset: number,
  size: number,
  fileSize: number,
) => ({ name, fileOffset, size, truncated: fileOffset + size > fileSize });

export const parseNroHeader = (
  bytes: Buffer,
  fileSize: number,
): Result<NroHeader, ParseFailureError> => {
  const header = readSwitchHeader(bytes, fileSize, "nro");
  if (!header.ok) return header;
  const reader = header.value;
  const size = reader.u32(0x18);
  if (size < NRO_HEADER_SIZE)
    return fail({
      kind: "malformed",
      format: "nro",
      detail: `NRO declares size ${String(size)}, smaller than its ${String(NRO_HEADER_SIZE)}-byte header`,
      offset: 0x18,
      field: "size",
    });
  const segments = SWITCH_SEGMENT_NAMES.map((name, index): NroSegment => {
    const at = 0x20 + index * 8;
    return nroFileRange(name, reader.u32(at), reader.u32(at + 4), fileSize);
  });
  for (const [index, segment] of segments.entries()) {
    const includesHeader =
      segment.name === "text" &&
      segment.fileOffset === 0 &&
      segment.size >= NRO_HEADER_SIZE;
    if (
      segment.size > 0 &&
      segment.fileOffset < NRO_HEADER_SIZE &&
      !includesHeader
    )
      return fail({
        kind: "malformed",
        format: "nro",
        detail: `NRO ${segment.name} segment offset ${String(segment.fileOffset)} overlaps the header`,
        offset: 0x20 + index * 8,
        field: `${segment.name}_segment.file_offset`,
      });
    if (segment.fileOffset + segment.size > size)
      return fail({
        kind: "malformed",
        format: "nro",
        detail: `NRO ${segment.name} segment ends at ${String(segment.fileOffset + segment.size)}, past the declared image size ${String(size)}`,
        offset: 0x20 + index * 8,
        field: `${segment.name}_segment`,
      });
  }
  const flags = reader.u32(0x1c);
  return ok({
    format: "nro",
    version: reader.u32(0x14),
    flags,
    unknownFlags: (flags & ~NRO_KNOWN_FLAGS) >>> 0,
    size,
    mod0Offset: reader.u32(0x04),
    moduleId: bytes.toString("hex", 0x40, 0x60),
    bssSize: reader.u32(0x38),
    additionalHeaderOffset: reader.u32(0x3c),
    embedded: extent(reader, 0x68),
    dynstr: extent(reader, 0x70),
    dynsym: extent(reader, 0x78),
    nonzeroReservedHeaderRanges: nonzeroRanges(
      reader,
      NRO_RESERVED_HEADER_RANGES,
    ),
    segments,
  });
};

export const parseNroAssetSection = (
  bytes: Buffer,
  offset: number,
  fileSize: number,
): Result<NroAssetSection | undefined, ParseFailureError> => {
  if (!ascii(bytes, 0, "ASET")) return ok(undefined);
  if (bytes.length < NRO_ASSET_HEADER_SIZE)
    return fail({
      kind: "truncated",
      format: "nro",
      detail: `NRO asset header is truncated: ${String(bytes.length)} of ${String(NRO_ASSET_HEADER_SIZE)} bytes`,
      offset,
      field: "asset_header",
      extent: {
        availableBytes: bytes.length,
        requiredBytes: NRO_ASSET_HEADER_SIZE,
      },
    });
  const reader = new BinaryReader(bytes, true, "nro");
  const assets: NroAsset[] = [];
  const rejected: string[] = [];
  const names: readonly SwitchAssetName[] = ["icon", "nacp", "romfs"];
  for (const [index, name] of names.entries()) {
    const at = 0x08 + index * 0x10;
    const relative = reader.word(at, 64);
    const size = reader.word(at + 8, 64);
    if (size === 0n) continue;
    if (relative < BigInt(NRO_ASSET_HEADER_SIZE)) {
      rejected.push(`NRO ${name} asset starts inside the ASET header`);
      continue;
    }
    const absolute = BigInt(offset) + relative;
    if (absolute + size > BigInt(Number.MAX_SAFE_INTEGER)) {
      rejected.push(`NRO ${name} asset range exceeds a safe file offset`);
      continue;
    }
    assets.push(nroFileRange(name, Number(absolute), Number(size), fileSize));
  }
  return ok({ offset, version: reader.u32(0x04), assets, rejected });
};
