import { hexLiteral as hex } from "./hexLiteral.js";
import { nulTerminatedPrintableAscii } from "./printableAscii.js";
import type {
  PsxExeEntryMetadata,
  PsxExeMetadata,
} from "./formatMetadata/psxExeMetadata.js";
import { BinaryReader } from "./binaryContainer.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";

export type { PsxExeMetadata };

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

const REGIONS: ReadonlyMap<
  string,
  NonNullable<PsxExeMetadata["region"]>
> = new Map([
  ["Sony Computer Entertainment Inc. for North America area", "north-america"],
  ["Sony Computer Entertainment Inc. for Japan area", "japan"],
  ["Sony Computer Entertainment Inc. for Europe area", "europe"],
]);

export const hasPsxExeMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= PSX_EXE_MAGIC.length &&
  Buffer.from(prefix.subarray(0, PSX_EXE_MAGIC.length)).toString("latin1") ===
    PSX_EXE_MAGIC;

const PSX_EXE_TAG_BYTES = "PS-X".length;

const hasTruncatedPsxExeMagic = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  fileSize >= PSX_EXE_TAG_BYTES &&
  fileSize < PSX_EXE_MAGIC.length &&
  prefix.length === fileSize &&
  PSX_EXE_MAGIC.startsWith(Buffer.from(prefix).toString("latin1"));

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

export const psxExeRecognition = (
  prefix: Uint8Array,
  fileSize: number,
): { readonly state: "recognized" } | undefined => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) return undefined;
  if (!hasPsxExeMagic(prefix) && !hasTruncatedPsxExeMagic(prefix, fileSize))
    return undefined;
  return { state: "recognized" };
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
  if (!hasPsxExeMagic(header) && !hasTruncatedPsxExeMagic(header, fileSize))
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
  const reader = BinaryReader.fromView(header, true, PSX_EXE_FORMAT);
  const word = (at: number): number => reader.u32(at);
  const limitations: string[] = [];
  const reserved = header.subarray(0x38, 0x4c);
  const firstReservedNonzero = reserved.findIndex((byte) => byte !== 0);
  if (firstReservedNonzero >= 0)
    limitations.push(
      `PS-X EXE header reserved bytes at 0x38..0x4B contain ${String(reserved.filter((byte) => byte !== 0).length)} nonzero byte(s), the first at offset 0x${(0x38 + firstReservedNonzero).toString(16)}; they are not interpreted.`,
    );
  const markerField = header.subarray(
    PSX_EXE_FIELD.regionMarker,
    PSX_EXE_HEADER_BYTES,
  );
  const markerEnd = markerField.indexOf(0);
  if (markerEnd >= 0) {
    const tail = markerField.subarray(markerEnd + 1);
    const firstTailNonzero = tail.findIndex((byte) => byte !== 0);
    if (firstTailNonzero >= 0)
      limitations.push(
        `PS-X EXE header region marker has ${String(tail.filter((byte) => byte !== 0).length)} nonzero byte(s) after its terminator, the first at offset 0x${(PSX_EXE_FIELD.regionMarker + markerEnd + 1 + firstTailNonzero).toString(16)}; they are not interpreted.`,
      );
  }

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
  const marker = nulTerminatedPrintableAscii(markerField);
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
