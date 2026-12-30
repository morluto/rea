import { hexBytes } from "../kernel/byteToHex.js";
import { BinaryReader } from "./binaryContainer.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import type {
  GbaRomEntryMetadata,
  GbaRomMetadata,
} from "./formatMetadata/handheldRomMetadata.js";
import { hex } from "./gameBoyRomHeader.js";
import {
  nulTerminatedPrintableAscii,
  printableAscii,
} from "./printableAscii.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";

export type { GbaRomMetadata };

export const GBA_FORMAT = "gba-rom";

export const GBA_HEADER_BYTES = 0xc0;
export const GBA_MULTIBOOT_HEADER_END = 0xe4;
export const GBA_MULTIBOOT_MAX_BYTES = 0x4_0000;

export const GBA_FIELD = {
  entry: 0x00,
  logo: [0x04, 0xa0],
  title: [0xa0, 0xac],
  gameCode: [0xac, 0xb0],
  makerCode: [0xb0, 0xb2],
  fixedValue: 0xb2,
  unitCode: 0xb3,
  deviceType: 0xb4,
  reserved: [0xb5, 0xbc],
  softwareVersion: 0xbc,
  complement: 0xbd,
  reservedTail: [0xbe, 0xc0],
  ramEntry: 0xc0,
  bootMode: 0xc4,
  slaveId: 0xc5,
  joybusEntry: 0xe0,
} as const;

export const GBA_FIXED_VALUE = 0x96;

const LOGO_SHA256 =
  "08a0153cfd6b0ea54b938f7d209933fa849da0d56f5a34c481060c9ff2fad818";

export const GBA_HEADER_ENTRY = "header.bin";
export const GBA_PROGRAM_ENTRY = "program.bin";

const headerReader = (bytes: Uint8Array): BinaryReader =>
  BinaryReader.fromView(bytes, true, GBA_FORMAT);

const isArmBranch = (word: number): boolean => word >>> 24 === 0xea;

export const armBranchTarget = (word: number, at: number): number | null => {
  if (!isArmBranch(word)) return null;
  const immediate = word & 0x00ff_ffff;
  const signed = immediate & 0x0080_0000 ? immediate - 0x0100_0000 : immediate;
  const target = at + 8 + signed * 4;
  return target >= 0 ? target : null;
};

const branchAt = (reader: BinaryReader, at: number) => {
  const instruction = reader.u32(at);
  return { instruction, target_offset: armBranchTarget(instruction, at) };
};

export const gbaComplementCheck = (header: Uint8Array): number => {
  let sum = 0;
  for (let offset = 0xa0; offset <= 0xbc; offset++) sum += header[offset] ?? 0;
  return -(sum + 0x19) & 0xff;
};

const testLogos = new Set<string>();
const GBA_LOGO_BYTES = GBA_FIELD.logo[1] - GBA_FIELD.logo[0];

/**
 * Accept a synthetic 156-byte logo in tests, so fixtures need not carry the
 * boot logo. The published logo is refused. Production readers do not call
 * this.
 */
export const registerGbaTestLogo = (logo: Uint8Array): void => {
  if (logo.length !== GBA_LOGO_BYTES)
    throw new Error(`test logo must be ${String(GBA_LOGO_BYTES)} bytes`);
  const digest = sha256Hex(logo);
  if (digest === LOGO_SHA256)
    throw new Error("test logo collides with the published boot logo");
  testLogos.add(digest);
};

const logoMatches = (header: Uint8Array): boolean => {
  const [start, end] = GBA_FIELD.logo;
  if (header.length < end) return false;
  const digest = sha256Hex(header.subarray(start, end));
  return digest === LOGO_SHA256 || testLogos.has(digest);
};

const hasGbaEntry = (prefix: Uint8Array): boolean =>
  prefix.length > GBA_FIELD.fixedValue &&
  isArmBranch(headerReader(prefix).u32(GBA_FIELD.entry)) &&
  prefix[GBA_FIELD.fixedValue] === GBA_FIXED_VALUE;

export const hasGbaRomHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= GBA_HEADER_BYTES &&
  hasGbaEntry(prefix) &&
  (logoMatches(prefix) ||
    gbaComplementCheck(prefix) === prefix[GBA_FIELD.complement]);

export type GbaRomClaim = { readonly state: "recognized" };

export const gbaRomRecognition = (
  prefix: Uint8Array,
  fileSize: number,
): GbaRomClaim | undefined => {
  if (fileSize < GBA_HEADER_BYTES)
    return hasGbaEntry(prefix) || logoMatches(prefix)
      ? { state: "recognized" }
      : undefined;
  return hasGbaRomHeader(prefix) ? { state: "recognized" } : undefined;
};

export interface GbaRomRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly metadata: GbaRomEntryMetadata;
}

export interface GbaRomImage {
  readonly metadata: GbaRomMetadata;
  readonly limitations: readonly string[];
  readonly entries: readonly GbaRomRegion[];
}

export const gbaRomRegions = (fileSize: number): readonly GbaRomRegion[] => [
  {
    path: GBA_HEADER_ENTRY,
    offset: 0,
    length: GBA_HEADER_BYTES,
    metadata: { kind: "gba-rom-entry", role: "header" },
  },
  {
    path: GBA_PROGRAM_ENTRY,
    offset: 0,
    length: fileSize,
    metadata: { kind: "gba-rom-entry", role: "program" },
  },
];

const GBA_ROM_WINDOW_BYTES = 0x200_0000;

export const parseGbaRom = (
  header: Uint8Array,
  fileSize: number,
): GbaRomImage => {
  if (fileSize < GBA_HEADER_BYTES)
    throw truncatedInput(
      GBA_FORMAT,
      `GBA cartridge header ends at ${hex(GBA_HEADER_BYTES, 2)}; the file ends at offset ${hex(fileSize, 2)}.`,
      {
        offset: fileSize,
        field: "header",
        extent: { availableBytes: fileSize, requiredBytes: GBA_HEADER_BYTES },
      },
    );
  const supplied = Math.min(fileSize, GBA_MULTIBOOT_HEADER_END);
  if (header.length < supplied)
    throw malformedInput(
      GBA_FORMAT,
      `The header needs ${String(supplied)} leading bytes; ${String(header.length)} were supplied.`,
      { offset: 0, field: "header" },
    );
  const limitations: string[] = [];
  const reader = headerReader(header);
  const byte = (offset: number): number => reader.u8(offset);

  const entry = branchAt(reader, GBA_FIELD.entry);
  if (entry.target_offset === null)
    limitations.push(
      isArmBranch(entry.instruction)
        ? `The ARM branch ${hex(entry.instruction, 8)} at 0x00 points before the start of the ROM and has no target file offset.`
        : `The word at 0x00 is ${hex(entry.instruction, 8)}, not an ARM branch, so the entry point is unknown.`,
    );
  else if (entry.target_offset + 4 > fileSize)
    limitations.push(
      `The cartridge entry branch targets offset ${hex(entry.target_offset, 2)}, but its 4-byte instruction is not fully present in the supplied ROM, which ends at offset ${hex(fileSize, 2)}.`,
    );
  const logo = logoMatches(header) ? "match" : "mismatch";
  if (logo === "mismatch")
    limitations.push(
      "Logo bytes 0x04..0xA0 differ from the boot logo the BIOS compares.",
    );
  const fixedValue = byte(GBA_FIELD.fixedValue);
  if (fixedValue !== GBA_FIXED_VALUE)
    limitations.push(
      `The fixed value at 0xB2 is ${hex(fixedValue, 2)}, not 0x96.`,
    );
  const declaredComplement = byte(GBA_FIELD.complement);
  const computedComplement = gbaComplementCheck(header);
  if (declaredComplement !== computedComplement)
    limitations.push(
      `Declared complement check ${hex(declaredComplement, 2)} differs from computed ${hex(computedComplement, 2)} over 0xA0..0xBC.`,
    );
  const [reservedStart, reservedEnd] = GBA_FIELD.reserved;
  const [tailStart, tailEnd] = GBA_FIELD.reservedTail;
  const reserved = header.subarray(reservedStart, reservedEnd);
  const tail = header.subarray(tailStart, tailEnd);
  if (![...reserved, ...tail].every((value) => value === 0))
    limitations.push(
      `Reserved header bytes at 0xB5..0xBC are ${hexBytes(reserved)} and at 0xBE..0xC0 are ${hexBytes(tail)}.`,
    );
  if (fileSize > GBA_ROM_WINDOW_BYTES)
    limitations.push(
      `The ${String(fileSize - GBA_ROM_WINDOW_BYTES)} bytes from offset ${hex(GBA_ROM_WINDOW_BYTES, 1)} lie past the 32 MiB cartridge window.`,
    );

  const ramEntry =
    fileSize >= GBA_FIELD.ramEntry + 4
      ? branchAt(reader, GBA_FIELD.ramEntry)
      : undefined;
  const multiboot =
    fileSize <= GBA_MULTIBOOT_MAX_BYTES &&
    ramEntry !== undefined &&
    ramEntry.target_offset !== null
      ? {
          ram_entry: ramEntry,
          boot_mode:
            fileSize > GBA_FIELD.bootMode ? byte(GBA_FIELD.bootMode) : null,
          slave_id:
            fileSize > GBA_FIELD.slaveId ? byte(GBA_FIELD.slaveId) : null,
          joybus_entry:
            fileSize >= GBA_MULTIBOOT_HEADER_END
              ? branchAt(reader, GBA_FIELD.joybusEntry)
              : null,
        }
      : null;
  if (multiboot !== null && fileSize < GBA_MULTIBOOT_HEADER_END)
    limitations.push(
      `The multiboot fields run to ${hex(GBA_MULTIBOOT_HEADER_END, 2)}; the file ends at offset ${hex(fileSize, 2)}, so the fields past it are unknown.`,
    );
  if (multiboot !== null && fileSize >= GBA_MULTIBOOT_HEADER_END) {
    for (const [label, entry] of [
      ["RAM", multiboot.ram_entry],
      ["Joybus", multiboot.joybus_entry],
    ] as const)
      if (
        entry !== null &&
        entry.target_offset !== null &&
        entry.target_offset + 4 > fileSize
      )
        limitations.push(
          `The multiboot ${label} entry branch targets offset ${hex(entry.target_offset, 2)}, but its 4-byte instruction is not fully present in the supplied ROM, which ends at offset ${hex(fileSize, 2)}.`,
        );
  }

  const [titleStart, titleEnd] = GBA_FIELD.title;
  const [gameStart, gameEnd] = GBA_FIELD.gameCode;
  const [makerStart, makerEnd] = GBA_FIELD.makerCode;
  const metadata = {
    kind: "gba-rom",
    rom_bytes: fileSize,
    entry,
    nintendo_logo: logo,
    title_raw_hex: hexBytes(header.subarray(titleStart, titleEnd)),
    title: nulTerminatedPrintableAscii(header.subarray(titleStart, titleEnd)),
    game_code: printableAscii(header.subarray(gameStart, gameEnd)),
    maker_code: printableAscii(header.subarray(makerStart, makerEnd)),
    fixed_value: fixedValue,
    unit_code: byte(GBA_FIELD.unitCode),
    device_type: byte(GBA_FIELD.deviceType),
    software_version: byte(GBA_FIELD.softwareVersion),
    complement_check: {
      status: declaredComplement === computedComplement ? "match" : "mismatch",
      declared: declaredComplement,
      computed: computedComplement,
    },
    multiboot_layout: multiboot === null ? "not-applicable" : "possible",
    multiboot,
  } satisfies GbaRomMetadata;

  return { metadata, limitations, entries: gbaRomRegions(fileSize) };
};
