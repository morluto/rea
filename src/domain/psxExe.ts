import type {
  PsxExeEntryMetadata,
  PsxExeMetadata,
} from "./formatMetadata/psxExeMetadata.js";
import { BinaryReader } from "./binaryContainer.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";

export type { PsxExeMetadata };

/**
 * PlayStation executable. A 2048-byte header starts with `PS-X EXE`, then
 * holds the initial PC at 0x10, GP at 0x14, text address and size at 0x18 and
 * 0x1C, data at 0x20, BSS at 0x28, stack base and offset at 0x30 and 0x34,
 * and an ASCII region marker from 0x4C. The text image follows at 0x800
 * (nocash PSX specifications, "CDROM File Formats"). Nothing here is
 * executed, decompressed or patched.
 */
export const PSX_EXE_FORMAT = "psx-exe";

export const PSX_EXE_MAGIC = "PS-X EXE";
export const PSX_EXE_HEADER_BYTES = 0x800;

export const PSX_EXE_FIELD = {
  initialPc: 0x10,
  initialGp: 0x14,
  textAddress: 0x18,
  textSize: 0x1c,
  dataAddress: 0x20,
  dataSize: 0x24,
  bssAddress: 0x28,
  bssSize: 0x2c,
  stackBase: 0x30,
  stackOffset: 0x34,
  regionMarker: 0x4c,
} as const;

export const PSX_EXE_HEADER_ENTRY = "header.bin";
export const PSX_EXE_TEXT_ENTRY = "text.bin";

// A Map, so a marker such as "constructor" cannot match an inherited key.
const REGIONS: ReadonlyMap<
  string,
  NonNullable<PsxExeMetadata["region"]>
> = new Map([
  ["Sony Computer Entertainment Inc. for North America area", "north-america"],
  ["Sony Computer Entertainment Inc. for Japan area", "japan"],
  ["Sony Computer Entertainment Inc. for Europe area", "europe"],
]);

const hex = (value: number): string => `0x${value.toString(16)}`;

/** Whether the prefix starts with the eight magic bytes. */
export const hasPsxExeMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= PSX_EXE_MAGIC.length &&
  Buffer.from(prefix.subarray(0, PSX_EXE_MAGIC.length)).toString("latin1") ===
    PSX_EXE_MAGIC;

const truncatedHeader = (fileSize: number) =>
  truncatedInput(
    PSX_EXE_FORMAT,
    `PS-X EXE header ends at ${hex(PSX_EXE_HEADER_BYTES)}; the file ends at offset ${hex(fileSize)}.`,
    {
      offset: fileSize,
      field: "header",
      extent: { availableBytes: fileSize, requiredBytes: PSX_EXE_HEADER_BYTES },
    },
  );

export type PsxExeClaim =
  | { readonly state: "recognized" }
  | { readonly state: "refused"; readonly reason: string };

/**
 * Claim a PS-X EXE by its magic. A file that ends inside the 2048-byte header
 * is refused with the offset where it ends.
 */
export const psxExeRecognition = (
  prefix: Uint8Array,
  fileSize: number,
): PsxExeClaim | undefined => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) return undefined;
  if (!hasPsxExeMagic(prefix)) return undefined;
  if (fileSize < PSX_EXE_HEADER_BYTES)
    return {
      state: "refused",
      reason: truncatedHeader(fileSize).message.replace(/\.$/u, ""),
    };
  return { state: "recognized" };
};

const regionMarker = (header: Uint8Array): string => {
  let text = "";
  for (let at = PSX_EXE_FIELD.regionMarker; at < PSX_EXE_HEADER_BYTES; at++) {
    const byte = header[at] ?? 0;
    if (byte === 0) break;
    text += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : "?";
  }
  return text;
};

export interface PsxExeRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly metadata: PsxExeEntryMetadata;
}

export interface PsxExeImage {
  readonly metadata: PsxExeMetadata;
  readonly limitations: readonly string[];
  readonly entries: readonly PsxExeRegion[];
}

/**
 * Interpret a PS-X EXE header. `header` holds the first 2048 bytes. A text
 * size that disagrees with the file is reported, and `text.bin` holds only
 * the bytes the file has.
 */
export const parsePsxExe = (
  header: Uint8Array,
  fileSize: number,
): PsxExeImage => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0)
    throw malformedInput(
      PSX_EXE_FORMAT,
      `The file size ${String(fileSize)} is not a non-negative integer.`,
      { offset: 0, field: "header" },
    );
  if (!hasPsxExeMagic(header))
    throw malformedInput(
      PSX_EXE_FORMAT,
      `The file does not start with "${PSX_EXE_MAGIC}".`,
      { offset: 0, field: "magic" },
    );
  if (fileSize < PSX_EXE_HEADER_BYTES) throw truncatedHeader(fileSize);
  if (header.length < PSX_EXE_HEADER_BYTES)
    throw malformedInput(
      PSX_EXE_FORMAT,
      `The header needs ${String(PSX_EXE_HEADER_BYTES)} leading bytes; ${String(header.length)} were supplied.`,
      { offset: 0, field: "header" },
    );
  // The length was checked above, so every field read stays in range.
  const reader = new BinaryReader(
    Buffer.from(header.buffer, header.byteOffset, header.byteLength),
    true,
    PSX_EXE_FORMAT,
  );
  const word = (at: number): number => reader.u32(at);
  const limitations: string[] = [];

  const text = {
    address: word(PSX_EXE_FIELD.textAddress),
    size: word(PSX_EXE_FIELD.textSize),
  };
  const declaredFileBytes = PSX_EXE_HEADER_BYTES + text.size;
  const available = fileSize - PSX_EXE_HEADER_BYTES;
  if (fileSize < declaredFileBytes)
    limitations.push(
      available === 0
        ? `The header declares ${String(text.size)} text bytes ending at offset ${hex(declaredFileBytes)}; the file ends at offset ${hex(fileSize)}, ${String(declaredFileBytes - fileSize)} bytes short, so no text.bin is served.`
        : `The header declares ${String(text.size)} text bytes ending at offset ${hex(declaredFileBytes)}; the file ends at offset ${hex(fileSize)}, ${String(declaredFileBytes - fileSize)} bytes short, so text.bin holds ${String(available)} bytes.`,
    );
  else if (fileSize > declaredFileBytes)
    limitations.push(
      `The header declares ${String(text.size)} text bytes ending at offset ${hex(declaredFileBytes)}; the ${String(fileSize - declaredFileBytes)} bytes from there to the end of the file are outside the text image.`,
    );
  if (text.size % PSX_EXE_HEADER_BYTES !== 0)
    limitations.push(
      `The text size ${hex(text.size)} is not a multiple of 2048 bytes, the sector size the BIOS loader reads.`,
    );

  const stack = {
    base: word(PSX_EXE_FIELD.stackBase),
    offset: word(PSX_EXE_FIELD.stackOffset),
  };
  const marker = regionMarker(header);
  const region = REGIONS.get(marker) ?? null;
  const textLength = Math.min(text.size, available);

  const metadata = {
    kind: "psx-exe",
    file_bytes: fileSize,
    initial_pc: word(PSX_EXE_FIELD.initialPc),
    initial_gp: word(PSX_EXE_FIELD.initialGp),
    text,
    data: {
      address: word(PSX_EXE_FIELD.dataAddress),
      size: word(PSX_EXE_FIELD.dataSize),
    },
    bss: {
      address: word(PSX_EXE_FIELD.bssAddress),
      size: word(PSX_EXE_FIELD.bssSize),
    },
    stack,
    initial_sp: stack.base === 0 ? null : (stack.base + stack.offset) >>> 0,
    region_marker: marker,
    region,
    declared_file_bytes: declaredFileBytes,
    size_agrees: fileSize === declaredFileBytes,
  } satisfies PsxExeMetadata;

  const entries: PsxExeRegion[] = [
    {
      path: PSX_EXE_HEADER_ENTRY,
      offset: 0,
      length: PSX_EXE_HEADER_BYTES,
      metadata: { kind: "psx-exe-entry", role: "header", load_address: null },
    },
  ];
  if (textLength > 0)
    entries.push({
      path: PSX_EXE_TEXT_ENTRY,
      offset: PSX_EXE_HEADER_BYTES,
      length: textLength,
      metadata: {
        kind: "psx-exe-entry",
        role: "text",
        load_address: text.address,
      },
    });
  return { metadata, limitations, entries };
};
