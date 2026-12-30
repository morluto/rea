import { NonzeroByteCounts } from "./nonzeroByteCounts.js";
import { hex16Literal as hex16 } from "./hex16Literal.js";
import { z } from "zod";

import { byteToHex } from "../kernel/byteToHex.js";
import { readUint16At, readUint32At } from "./binaryContainer.js";
import { Budget } from "./budget.js";
import { decodeLimit, malformedInput, truncatedInput } from "./parseFailure.js";
import { isPortablePathSegment } from "./portablePathSegment.js";
import { unaccountedBytes, unaccountedRanges } from "./unaccountedBytes.js";
import { offset, uint16, uint32, uint8 } from "./formatMetadata/primitives.js";

export const NDS_FORMAT = "nds";

export const NDS_HEADER_BYTES = 0x200;
export const NDS_UNREADABLE_AREA_OFFSET = 0x1000;
export const NDS_UNREADABLE_AREA_BYTES = 0x3000;
const HEADER_CRC_OFFSET = 0x15e;
const LOGO_OFFSET = 0xc0;
const LOGO_CRC_OFFSET = 0x15c;
export const NDS_LOGO_CRC = 0xcf56;
const NDS_CAPACITY_UNIT = 128 * 1024;
export const NDS_BANNER_MAX_BYTES = 0x23c0;
const BANNER_SIZES: Readonly<Record<number, number>> = {
  1: 0x840,
  2: 0x940,
  3: 0xa40,
  0x103: NDS_BANNER_MAX_BYTES,
};
const BANNER_CRC_RANGES = [
  { field: 2, start: 0x20, end: 0x840 },
  { field: 4, start: 0x20, end: 0x940 },
  { field: 6, start: 0x20, end: 0xa40 },
  { field: 8, start: 0x1240, end: NDS_BANNER_MAX_BYTES },
] as const;

const FIRST_DIRECTORY_ID = 0xf000;
export const NDS_MAX_FILES = FIRST_DIRECTORY_ID;
export const NDS_MAX_DIRECTORIES = 0x1_0000 - FIRST_DIRECTORY_ID;
const FAT_ENTRY_BYTES = 8;
const OVERLAY_ENTRY_BYTES = 32;
const FNT_MAIN_ENTRY_BYTES = 8;
const MAX_NAME_BYTES = 0x7f;
export const NDS_MAX_FAT_BYTES = NDS_MAX_FILES * FAT_ENTRY_BYTES;
export const NDS_MAX_OVERLAY_TABLE_BYTES = NDS_MAX_FILES * OVERLAY_ENTRY_BYTES;
export const NDS_MAX_FNT_BYTES =
  NDS_MAX_DIRECTORIES * FNT_MAIN_ENTRY_BYTES +
  NDS_MAX_FILES * (1 + MAX_NAME_BYTES) +
  NDS_MAX_DIRECTORIES * (1 + MAX_NAME_BYTES + 2) +
  NDS_MAX_DIRECTORIES;
export const NDS_MAX_DIRECTORY_DEPTH = 64;
export const NDS_MAX_PATH_BYTES = 16 * 1024 * 1024;
export const NDS_DIRECTORY_DEPTH_LIMIT = "nds.directory_depth";
export const NDS_PATH_BYTES_LIMIT = "nds.path_bytes";

export interface NdsLayoutLimits {
  readonly maxDirectoryDepth?: number;
  readonly maxPathBytes?: number;
}

export const ndsCrc16 = (bytes: Uint8Array): number => {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
};

const DSI_BINARIES = [
  ["ARM9i", 0x1c0],
  ["ARM7i", 0x1d0],
] as const;

const UNIT_CODES = { 0: "nds", 2: "nds-dsi", 3: "dsi" } as const;

export const hasNdsHeader = (prefix: Uint8Array): boolean => {
  if (prefix.length < LOGO_CRC_OFFSET + 2) return false;
  if (!Object.hasOwn(UNIT_CODES, prefix[0x12]!)) return false;
  if (readUint32At(prefix, 0x20, true) < NDS_HEADER_BYTES) return false;
  const declared = readUint16At(prefix, LOGO_CRC_OFFSET, true);
  const logoMatches =
    ndsCrc16(prefix.subarray(LOGO_OFFSET, LOGO_CRC_OFFSET)) === declared;
  if (declared !== NDS_LOGO_CRC && !logoMatches) return false;
  if (declared === NDS_LOGO_CRC && logoMatches) return true;
  return (
    prefix.length >= HEADER_CRC_OFFSET + 2 &&
    ndsCrc16(prefix.subarray(0, HEADER_CRC_OFFSET)) ===
      readUint16At(prefix, HEADER_CRC_OFFSET, true)
  );
};

const binarySchema = z.strictObject({
  rom_offset: uint32,
  entry_address: uint32,
  ram_address: uint32,
  size: uint32,
});
const tableSchema = z.strictObject({ offset: uint32, length: uint32 });
const crcSchema = z.strictObject({ declared: uint16, computed: uint16 });

export const ndsMetadataSchema = z.strictObject({
  kind: z.literal("nds"),
  title: z.string(),
  game_code: z.string(),
  maker_code: z.string(),
  unit_code: uint8,
  unit: z.enum(["nds", "nds-dsi", "dsi"]),
  device_capacity: uint8,
  rom_version: uint8,
  arm9: binarySchema,
  arm7: binarySchema,
  fnt: tableSchema,
  fat: tableSchema,
  arm9_overlay_table: tableSchema,
  arm7_overlay_table: tableSchema,
  banner_offset: uint32,
  total_used_rom_size: uint32,
  header_size: uint32,
  logo_crc: crcSchema,
  header_crc: crcSchema,
  file_count: offset,
  directory_count: offset,
  arm9_overlay_count: offset,
  arm7_overlay_count: offset,
});
export type NdsMetadata = z.infer<typeof ndsMetadataSchema>;

const overlaySchema = z.strictObject({
  overlay_id: uint32,
  ram_address: uint32,
  ram_size: uint32,
  bss_size: uint32,
  static_init_start: uint32,
  static_init_end: uint32,
  flags: uint32,
});
export type NdsOverlay = z.infer<typeof overlaySchema>;

export const ndsEntryMetadataSchema = z.strictObject({
  kind: z.literal("nds-entry"),
  role: z.enum([
    "arm9",
    "arm7",
    "banner",
    "arm9-overlay",
    "arm7-overlay",
    "file",
  ]),
  file_id: uint16.nullable(),
  ram_address: uint32.nullable(),
  entry_address: uint32.nullable(),
  overlay: overlaySchema.nullable(),
});
export type NdsEntryMetadata = z.infer<typeof ndsEntryMetadataSchema>;

export interface NdsRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly metadata: NdsEntryMetadata;
}

export interface NdsHeader {
  readonly metadata: Omit<
    NdsMetadata,
    | "file_count"
    | "directory_count"
    | "arm9_overlay_count"
    | "arm7_overlay_count"
  >;
  readonly limitations: readonly string[];
}

const ascii = (
  header: Uint8Array,
  field: string,
  at: number,
  length: number,
  limitations: string[],
): string => {
  const bytes = header.subarray(at, at + length);
  let text = "";
  let seenNul = false;
  let lossy = false;
  for (const byte of bytes) {
    if (seenNul) {
      if (byte !== 0) lossy = true;
      continue;
    }
    if (byte === 0) {
      seenNul = true;
      continue;
    }
    if (byte >= 0x20 && byte <= 0x7e) text += String.fromCharCode(byte);
    else {
      text += "?";
      lossy = true;
    }
  }
  if (lossy) {
    const raw = Array.from(bytes, byteToHex).join(" ");
    limitations.push(
      `DS header ${field} at ${hex16(at)} is not clean NUL-padded ASCII; raw bytes ${raw}; the shown text replaces unprintable bytes with ? and drops bytes after the first NUL.`,
    );
  }
  return text;
};

const binaryAt = (header: Uint8Array, at: number) => ({
  rom_offset: readUint32At(header, at, true),
  entry_address: readUint32At(header, at + 4, true),
  ram_address: readUint32At(header, at + 8, true),
  size: readUint32At(header, at + 12, true),
});
const tableAt = (header: Uint8Array, at: number) => ({
  offset: readUint32At(header, at, true),
  length: readUint32At(header, at + 4, true),
});

export const parseNdsHeader = (header: Uint8Array): NdsHeader => {
  if (header.length < NDS_HEADER_BYTES)
    throw truncatedInput(
      NDS_FORMAT,
      `DS cartridge header needs ${String(NDS_HEADER_BYTES)} bytes; the file has ${String(header.length)}`,
      {
        offset: 0,
        field: "header",
        extent: {
          availableBytes: header.length,
          requiredBytes: NDS_HEADER_BYTES,
        },
      },
    );
  const unitCode = header[0x12]!;
  const unit = UNIT_CODES[unitCode as keyof typeof UNIT_CODES] as
    | NdsMetadata["unit"]
    | undefined;
  if (unit === undefined)
    throw malformedInput(
      NDS_FORMAT,
      `DS cartridge unit code ${String(unitCode)} is not 0, 2 or 3`,
      { offset: 0x12, field: "unit_code" },
    );
  const logoCrc = {
    declared: readUint16At(header, LOGO_CRC_OFFSET, true),
    computed: ndsCrc16(header.subarray(LOGO_OFFSET, LOGO_CRC_OFFSET)),
  };
  const headerCrc = {
    declared: readUint16At(header, HEADER_CRC_OFFSET, true),
    computed: ndsCrc16(header.subarray(0, HEADER_CRC_OFFSET)),
  };
  const limitations: string[] = [];
  if (logoCrc.declared !== logoCrc.computed)
    limitations.push(
      `DS logo CRC does not match: declared ${hex16(logoCrc.declared)}, computed ${hex16(logoCrc.computed)}.`,
    );
  if (headerCrc.declared !== headerCrc.computed)
    limitations.push(
      `DS header CRC does not match: declared ${hex16(headerCrc.declared)}, computed ${hex16(headerCrc.computed)}; header fields may be corrupt.`,
    );
  if (unit !== "nds")
    for (const [name, at] of DSI_BINARIES) {
      const romOffset = readUint32At(header, at, true);
      const size = readUint32At(header, at + 12, true);
      if (size > 0)
        limitations.push(
          `DS header declares a DSi ${name} binary at ${String(romOffset)} (${String(size)} bytes); it is not listed.`,
        );
    }
  const title = ascii(header, "title", 0x00, 12, limitations);
  const gameCode = ascii(header, "game_code", 0x0c, 4, limitations);
  const makerCode = ascii(header, "maker_code", 0x10, 2, limitations);
  return {
    metadata: {
      kind: "nds",
      title,
      game_code: gameCode,
      maker_code: makerCode,
      unit_code: unitCode,
      unit,
      device_capacity: header[0x14]!,
      rom_version: header[0x1e]!,
      arm9: binaryAt(header, 0x20),
      arm7: binaryAt(header, 0x30),
      fnt: tableAt(header, 0x40),
      fat: tableAt(header, 0x48),
      arm9_overlay_table: tableAt(header, 0x50),
      arm7_overlay_table: tableAt(header, 0x58),
      banner_offset: readUint32At(header, 0x68, true),
      total_used_rom_size: readUint32At(header, 0x80, true),
      header_size: readUint32At(header, 0x84, true),
      logo_crc: logoCrc,
      header_crc: headerCrc,
    },
    limitations,
  };
};

export interface NdsTables {
  readonly fnt: Uint8Array | undefined;
  readonly fat: Uint8Array | undefined;
  readonly arm9Overlays: Uint8Array | undefined;
  readonly arm7Overlays: Uint8Array | undefined;
  readonly banner?: Uint8Array | undefined;
  readonly unreadableArea?: Uint8Array | undefined;
}

export const ndsTableReadRange = (
  name: string,
  table: { readonly offset: number; readonly length: number },
  fileSize: number,
  ceiling: number,
):
  | {
      readonly offset: number;
      readonly length: number;
      readonly limitations: readonly string[];
    }
  | { readonly offset: undefined; readonly limitations: readonly string[] } => {
  if (table.length === 0) return { offset: undefined, limitations: [] };
  if (table.offset >= fileSize)
    return {
      offset: undefined,
      limitations: [
        `DS ${name} at ${String(table.offset)} starts past the ${String(fileSize)}-byte file; it was not read.`,
      ],
    };
  const limitations: string[] = [];
  let length = table.length;
  if (table.offset + length > fileSize) {
    length = fileSize - table.offset;
    limitations.push(
      `DS ${name} declares ${String(table.length)} bytes at ${String(table.offset)} but the file ends after ${String(length)}; the remainder was not read.`,
    );
  }
  if (length > ceiling) {
    limitations.push(
      `DS ${name} declares ${String(table.length)} bytes, more than the ${String(ceiling)} the 16-bit file ID space can describe; only the first ${String(ceiling)} were read.`,
    );
    length = ceiling;
  }
  return { offset: table.offset, length, limitations };
};

interface FatRange {
  readonly start: number;
  readonly end: number;
}

export interface NdsLayout {
  readonly metadata: NdsMetadata;
  readonly regions: readonly NdsRegion[];
  readonly limitations: readonly string[];
  readonly complete: boolean;
}

const isSafeName = (name: string): boolean =>
  /^[\x20-\x7e]+$/u.test(name) && isPortablePathSegment(name);

export const NDS_LIMITATION_EXAMPLES = 8;

const fntSubtableEnds = (
  fnt: Uint8Array,
  mainTableBytes: number,
  directories: number,
): ReadonlyMap<number, number> => {
  const starts = new Map<number, number>();
  for (let index = 0; index < directories; index++) {
    const start = readUint32At(fnt, index * FNT_MAIN_ENTRY_BYTES, true);
    if (start >= mainTableBytes && start < fnt.length)
      starts.set(start, (starts.get(start) ?? 0) + 1);
  }
  const ordered = [...starts.keys()].sort((left, right) => left - right);
  const ends = new Map<number, number>();
  for (const [index, start] of ordered.entries()) {
    if (starts.get(start) === 1)
      ends.set(start, ordered[index + 1] ?? fnt.length);
  }
  return ends;
};

export const parseNdsLayout = (
  header: NdsHeader,
  tables: NdsTables,
  fileSize: number,
  tableLimitations: readonly string[] = [],
  limits?: NdsLayoutLimits,
): NdsLayout => {
  const maxDirectoryDepth =
    limits?.maxDirectoryDepth ?? NDS_MAX_DIRECTORY_DEPTH;
  const maxPathBytes = limits?.maxPathBytes ?? NDS_MAX_PATH_BYTES;
  const pathBudget = new Budget(maxPathBytes);
  const pathLimitFailure = (required: number) =>
    decodeLimit(
      NDS_FORMAT,
      `DS ROM expanded member paths exceed the ${String(maxPathBytes)}-byte allowance.`,
      { name: NDS_PATH_BYTES_LIMIT, maximum: maxPathBytes, required },
      { field: "fnt" },
    );
  const chargePath = (pathBytes: number): void => {
    pathBudget.charge(pathBytes, () =>
      pathLimitFailure(pathBudget.used + pathBytes),
    );
  };
  const limitations = [...header.limitations, ...tableLimitations];
  const repeated = new Map<string, number>();
  const note = (kind: string, message: string) => {
    const count = (repeated.get(kind) ?? 0) + 1;
    repeated.set(kind, count);
    if (count <= NDS_LIMITATION_EXAMPLES) limitations.push(message);
  };
  const regions: NdsRegion[] = [];
  const { metadata } = header;

  if (metadata.header_size > fileSize)
    limitations.push(
      `DS header_size ${String(metadata.header_size)} extends past the ${String(fileSize)}-byte file; the header area beyond the file was not read.`,
    );

  for (const [role, binary] of [
    ["arm9", metadata.arm9],
    ["arm7", metadata.arm7],
  ] as const) {
    if (binary.rom_offset + binary.size > fileSize) {
      limitations.push(
        `DS ${role.toUpperCase()} binary at ${String(binary.rom_offset)} (${String(binary.size)} bytes) ends past the ${String(fileSize)}-byte file; it is not listed.`,
      );
      continue;
    }
    const path = `${role}.bin`;
    chargePath(path.length);
    regions.push({
      path,
      offset: binary.rom_offset,
      length: binary.size,
      metadata: {
        kind: "nds-entry",
        role,
        file_id: null,
        ram_address: binary.ram_address,
        entry_address: binary.entry_address,
        overlay: null,
      },
    });
  }

  if (metadata.banner_offset !== 0) {
    const at = metadata.banner_offset;
    const banner = tables.banner;
    if (at >= fileSize)
      limitations.push(
        `DS banner at ${String(at)} starts past the ${String(fileSize)}-byte file; it is not listed.`,
      );
    else if (banner === undefined || banner.length < 2)
      limitations.push(
        `DS banner at ${String(at)} was not read in full; it is not listed.`,
      );
    else {
      const version = readUint16At(banner, 0, true);
      const size = BANNER_SIZES[version];
      if (size === undefined)
        limitations.push(
          `DS banner at ${String(at)} has version ${hex16(version)}, which is not 1, 2, 3 or 0x0103; its size is unknown and it is not listed.`,
        );
      else if (at + size > fileSize)
        limitations.push(
          `DS banner at ${String(at)} (${String(size)} bytes) ends past the ${String(fileSize)}-byte file; it is not listed.`,
        );
      else if (banner.length < size)
        limitations.push(
          `DS banner at ${String(at)} (${String(size)} bytes) was not read in full; it is not listed.`,
        );
      else {
        for (const crc of BANNER_CRC_RANGES) {
          if (crc.end > size) continue;
          const declared = readUint16At(banner, crc.field, true);
          const computed = ndsCrc16(banner.subarray(crc.start, crc.end));
          if (declared !== computed)
            limitations.push(
              `DS banner CRC at banner offset ${hex16(crc.field)} does not match: declared ${hex16(declared)}, computed ${hex16(computed)}.`,
            );
        }
        chargePath("banner.bin".length);
        regions.push({
          path: "banner.bin",
          offset: at,
          length: size,
          metadata: {
            kind: "nds-entry",
            role: "banner",
            file_id: null,
            ram_address: null,
            entry_address: null,
            overlay: null,
          },
        });
      }
    }
  }

  const fat: (FatRange | undefined)[] = [];
  if (tables.fat !== undefined) {
    if (tables.fat.length % FAT_ENTRY_BYTES !== 0)
      limitations.push(
        `DS FAT is ${String(tables.fat.length)} bytes, not a multiple of ${String(FAT_ENTRY_BYTES)}; the trailing bytes were ignored.`,
      );
    for (
      let at = 0;
      at + FAT_ENTRY_BYTES <= tables.fat.length;
      at += FAT_ENTRY_BYTES
    ) {
      const id = at / FAT_ENTRY_BYTES;
      const start = readUint32At(tables.fat, at, true);
      const end = readUint32At(tables.fat, at + 4, true);
      if (end < start || end > fileSize) {
        note(
          "FAT entry",
          `DS FAT entry ${String(id)} spans ${String(start)}-${String(end)}, outside the ${String(fileSize)}-byte file; file ${String(id)} is not listed.`,
        );
        fat.push(undefined);
      } else fat.push({ start, end });
    }
  }
  const claimed = new Set<number>();
  const fileRegion = (
    id: number,
    path: string,
    role: NdsEntryMetadata["role"],
    overlay: NdsOverlay | null,
  ): void => {
    const range = fat[id];
    if (range === undefined) return;
    claimed.add(id);
    regions.push({
      path,
      offset: range.start,
      length: range.end - range.start,
      metadata: {
        kind: "nds-entry",
        role,
        file_id: id,
        ram_address: null,
        entry_address: null,
        overlay,
      },
    });
  };

  const overlayCounts = { arm9: 0, arm7: 0 };
  for (const [cpu, bytes] of [
    ["arm9", tables.arm9Overlays],
    ["arm7", tables.arm7Overlays],
  ] as const) {
    if (bytes === undefined) continue;
    if (bytes.length % OVERLAY_ENTRY_BYTES !== 0)
      limitations.push(
        `DS ${cpu.toUpperCase()} overlay table is ${String(bytes.length)} bytes, not a multiple of ${String(OVERLAY_ENTRY_BYTES)}; the trailing bytes were ignored.`,
      );
    const seen = new Set<number>();
    for (
      let at = 0;
      at + OVERLAY_ENTRY_BYTES <= bytes.length;
      at += OVERLAY_ENTRY_BYTES
    ) {
      overlayCounts[cpu] += 1;
      const overlay: NdsOverlay = {
        overlay_id: readUint32At(bytes, at, true),
        ram_address: readUint32At(bytes, at + 4, true),
        ram_size: readUint32At(bytes, at + 8, true),
        bss_size: readUint32At(bytes, at + 12, true),
        static_init_start: readUint32At(bytes, at + 16, true),
        static_init_end: readUint32At(bytes, at + 20, true),
        flags: readUint32At(bytes, at + 28, true),
      };
      const fileId = readUint32At(bytes, at + 24, true);
      if (seen.has(overlay.overlay_id)) {
        note(
          "overlay entry",
          `DS ${cpu.toUpperCase()} overlay ${String(overlay.overlay_id)} is declared more than once; only the first is listed.`,
        );
        continue;
      }
      seen.add(overlay.overlay_id);
      if (fileId >= fat.length || fat[fileId] === undefined)
        note(
          "overlay entry",
          `DS ${cpu.toUpperCase()} overlay ${String(overlay.overlay_id)} names file ${String(fileId)}, which has no valid FAT entry; it is not listed.`,
        );
      else if (claimed.has(fileId))
        note(
          "overlay entry",
          `DS ${cpu.toUpperCase()} overlay ${String(overlay.overlay_id)} names file ${String(fileId)}, which another entry already claimed; it is not listed.`,
        );
      else {
        const overlayPath = `overlays/${cpu}/overlay_${String(overlay.overlay_id).padStart(4, "0")}.bin`;
        chargePath(overlayPath.length);
        fileRegion(fileId, overlayPath, `${cpu}-overlay`, overlay);
      }
    }
  }

  let directoryCount = 0;
  const fnt = tables.fnt;
  if (fnt !== undefined && fnt.length > 0) {
    if (fnt.length < FNT_MAIN_ENTRY_BYTES)
      limitations.push(
        "DS FNT is shorter than its root directory entry; no names were read.",
      );
    else {
      const declaredDirectories = readUint16At(fnt, 6, true);
      const mainTableBytes = declaredDirectories * FNT_MAIN_ENTRY_BYTES;
      const presentDirectories = Math.floor(fnt.length / FNT_MAIN_ENTRY_BYTES);
      if (mainTableBytes > fnt.length) {
        const missingDirectories = declaredDirectories - presentDirectories;
        limitations.push(
          `DS FNT main table is missing ${String(missingDirectories)} of its ${String(declaredDirectories)} declared directory rows.`,
        );
      }
      if (readUint32At(fnt, 0, true) < mainTableBytes)
        note(
          "FNT subtable",
          "DS FNT root subtable starts inside the declared main table.",
        );
      const walkableDirectories = Math.min(
        declaredDirectories,
        presentDirectories,
        NDS_MAX_DIRECTORIES,
      );
      const visited = new Set<number>();
      const pending: {
        id: number;
        parent?: number;
        path: string;
        depth: number;
      }[] = [{ id: FIRST_DIRECTORY_ID, path: "", depth: 0 }];
      const subtableEnds = fntSubtableEnds(
        fnt,
        mainTableBytes,
        walkableDirectories,
      );
      while (pending.length > 0) {
        const { id, parent, path, depth } = pending.pop()!;
        const index = id - FIRST_DIRECTORY_ID;
        if (visited.has(id)) {
          note(
            "FNT directory",
            `DS FNT directory ${String(id)} is reached more than once (a loop or shared subdirectory); only its first path is listed.`,
          );
          continue;
        }
        visited.add(id);
        if (index >= walkableDirectories) {
          note(
            "FNT directory",
            `DS FNT directory ${String(id)} at /${path} has no usable main-table row; its contents are not listed.`,
          );
          continue;
        }
        directoryCount += 1;
        const main = index * FNT_MAIN_ENTRY_BYTES;
        if (parent !== undefined) {
          const declaredParent = readUint16At(fnt, main + 6, true);
          if (declaredParent !== parent)
            note(
              "FNT directory",
              `DS FNT directory ${String(id)} declares parent ${String(declaredParent)} but was reached from directory ${String(parent)}.`,
            );
        }
        let at = readUint32At(fnt, main, true);
        const subtableEnd = subtableEnds.get(at);
        if (subtableEnd === undefined) {
          note(
            "FNT subtable",
            `DS FNT subtables overlap or have an unusable start: directory ${String(id)} starts at byte ${String(at)}; its names are not listed.`,
          );
          continue;
        }
        let fileId = readUint16At(fnt, main + 4, true);
        const names = new Set<string>();
        for (;;) {
          if (at >= subtableEnd) {
            note(
              "FNT subtable",
              `DS FNT subtable for directory ${String(id)} runs past its subtable bounds; its remaining names are not listed.`,
            );
            break;
          }
          const type = fnt[at]!;
          const length = type & 0x7f;
          const isDirectory = type > 0x80;
          const end =
            type === 0 ? at + 1 : at + 1 + length + (isDirectory ? 2 : 0);
          if (type === 0) break;
          if (type === 0x80) {
            note(
              "FNT subtable",
              `DS FNT directory ${String(id)} uses reserved entry type 0x80; its remaining names are not listed.`,
            );
            break;
          }
          if (end > subtableEnd) {
            note(
              "FNT subtable",
              `DS FNT entry in directory ${String(id)} runs past its subtable bounds; its remaining names are not listed.`,
            );
            break;
          }
          const raw = fnt.subarray(at + 1, at + 1 + length);
          const name = Buffer.from(raw).toString("latin1");
          const safe = isSafeName(name) && !names.has(name);
          if (!safe)
            note(
              "FNT name",
              names.has(name)
                ? `DS FNT directory ${String(id)} names ${JSON.stringify(name)} twice; the later entry is listed by file ID.`
                : `DS FNT name ${JSON.stringify(name)} in directory ${String(id)} is not a portable path segment; it is listed by file ID.`,
            );
          names.add(name);
          const childBytes =
            path === "" ? name.length : path.length + 1 + name.length;
          if (isDirectory) {
            const childId = readUint16At(fnt, at + 1 + length, true);
            if (childId < FIRST_DIRECTORY_ID)
              note(
                "FNT subdirectory",
                `DS FNT subdirectory ${JSON.stringify(name)} names ID ${String(childId)}, which is not a directory ID; it is not listed.`,
              );
            else if (safe) {
              const childDepth = depth + 1;
              if (childDepth > maxDirectoryDepth)
                throw decodeLimit(
                  NDS_FORMAT,
                  `DS FNT directory depth exceeds the ${String(maxDirectoryDepth)}-level allowance.`,
                  {
                    name: NDS_DIRECTORY_DEPTH_LIMIT,
                    maximum: maxDirectoryDepth,
                    required: childDepth,
                  },
                  { field: "fnt" },
                );
              if (5 + childBytes > maxPathBytes)
                throw pathLimitFailure(5 + childBytes);
              pending.push({
                id: childId,
                parent: id,
                path: path === "" ? name : `${path}/${name}`,
                depth: childDepth,
              });
            } else
              note(
                "FNT subdirectory",
                `DS FNT subdirectory ${String(childId)} has no usable name; its files are listed by file ID.`,
              );
          } else {
            if (fileId >= NDS_MAX_FILES || fileId >= fat.length)
              note(
                "FNT file",
                `DS FNT file ${JSON.stringify(path === "" ? name : `${path}/${name}`)} is file ${String(fileId)}, which has no FAT entry; it is not listed.`,
              );
            else if (safe && claimed.has(fileId))
              note(
                "FNT file",
                `DS FNT file ${JSON.stringify(path === "" ? name : `${path}/${name}`)} is file ${String(fileId)}, which another entry already claimed; the name is not listed.`,
              );
            else if (safe && fat[fileId] !== undefined) {
              chargePath(5 + childBytes);
              const child = path === "" ? name : `${path}/${name}`;
              fileRegion(fileId, `data/${child}`, "file", null);
            }
            fileId += 1;
          }
          at = end;
        }
      }
      const unreachableDirectories = walkableDirectories - directoryCount;
      if (unreachableDirectories > 0)
        limitations.push(
          `DS FNT has ${String(unreachableDirectories)} declared directory row(s) not reached from the root.`,
        );
    }
  }

  for (let id = 0; id < fat.length; id++)
    if (!claimed.has(id) && fat[id] !== undefined) {
      const fatPath = `fat/${String(id).padStart(5, "0")}.bin`;
      chargePath(fatPath.length);
      fileRegion(id, fatPath, "file", null);
    }

  for (const [kind, count] of repeated)
    if (count > NDS_LIMITATION_EXAMPLES)
      limitations.push(
        `DS ${kind}: ${String(count - NDS_LIMITATION_EXAMPLES)} more limitations of this kind are not itemized.`,
      );

  if (tables.unreadableArea !== undefined) {
    const unreadableArea = tables.unreadableArea;
    const areaStart = NDS_UNREADABLE_AREA_OFFSET;
    const areaEnd = areaStart + unreadableArea.length;
    const covered = [
      ...regions,
      metadata.fnt,
      metadata.fat,
      metadata.arm9_overlay_table,
      metadata.arm7_overlay_table,
    ].map(({ offset, length }) => ({ offset, size: length }));
    const counts = new NonzeroByteCounts();
    for (const { offset, length } of unaccountedRanges(
      areaStart,
      areaEnd,
      covered,
    )) {
      const start = offset - areaStart;
      counts.observe(unreadableArea.subarray(start, start + length), offset);
    }
    if (counts.firstNonzero !== undefined)
      limitations.push(
        `${String(counts.nonzeroBytes)} nonzero byte(s) in the DS cartridge unreadable area, the first at offset ${String(counts.firstNonzero)}, were not exposed as entries.`,
      );
  }

  if (metadata.unit !== "dsi" || metadata.game_code.startsWith("D")) {
    const capacity = NDS_CAPACITY_UNIT * 2 ** metadata.device_capacity;
    const lastDeclaredEnd = regions.reduce(
      (end, region) => Math.max(end, region.offset + region.length),
      capacity,
    );
    const tail = unaccountedBytes(lastDeclaredEnd, fileSize, []);
    if (tail.bytes > 0)
      limitations.push(
        `${String(tail.bytes)} byte(s) after the declared ${String(capacity)}-byte cartridge capacity, starting at offset ${String(tail.firstOffset)}, were not exposed as entries.`,
      );
  }

  return {
    metadata: {
      ...metadata,
      file_count: fat.length,
      directory_count: directoryCount,
      arm9_overlay_count: overlayCounts.arm9,
      arm7_overlay_count: overlayCounts.arm7,
    },
    regions,
    limitations,
    complete: limitations.length === 0,
  };
};
