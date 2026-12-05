import { byteToHex } from "../kernel/byteToHex.js";
import { BinaryReader } from "./binaryContainer.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import type {
  GbaRomEntryMetadata,
  GbaRomMetadata,
} from "./formatMetadata/handheldRomMetadata.js";
import { handheldText } from "./gameBoyRomHeader.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";

export type { GbaRomMetadata };

/**
 * Game Boy Advance cartridge image. The 192-byte header starts with an ARM
 * `B` to the entry point, then the 156-byte boot logo at 0x04, title at 0xA0,
 * game code at 0xAC, maker code at 0xB0, fixed value 0x96 at 0xB2, unit code
 * at 0xB3, device type at 0xB4, software version at 0xBC and the complement
 * check at 0xBD (GBATEK, "GBA Cartridge Header"). A multiboot image repeats
 * the layout and adds fields at 0xC0..0xE4. Nothing here is executed,
 * decompressed or patched.
 */
export const GBA_FORMAT = "gba-rom";

export const GBA_HEADER_BYTES = 0xc0;
/** First byte after the multiboot fields at 0xC0..0xE4. */
export const GBA_MULTIBOOT_HEADER_END = 0xe4;
/** Work RAM a multiboot image is transferred into. */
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

/** SHA-256 of the 156-byte boot logo, so the logo stays out of the source. */
const LOGO_SHA256 =
  "08a0153cfd6b0ea54b938f7d209933fa849da0d56f5a34c481060c9ff2fad818";

export const GBA_HEADER_ENTRY = "header.bin";
export const GBA_PROGRAM_ENTRY = "program.bin";

const hexBytes = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byteToHex(byte)).join("");

const hex = (value: number, digits: number): string =>
  `0x${value.toString(16).padStart(digits, "0")}`;

/** A little-endian {@link BinaryReader} over caller-validated header bytes. */
const headerReader = (bytes: Uint8Array): BinaryReader =>
  new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    GBA_FORMAT,
  );

/** Whether `word` is ARM `B` with condition AL (top byte 0xEA). */
const isArmBranch = (word: number): boolean => word >>> 24 === 0xea;

/** The file offset an ARM `B` stored at `at` reaches, or null. */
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

/** Complement check: `-(sum of 0xA0..0xBC) - 0x19`, low eight bits. */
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
  const digest = sha256Hex(header.subarray(start, end));
  return digest === LOGO_SHA256 || testLogos.has(digest);
};

/**
 * Claim a GBA image from a header-length prefix: an ARM `B` at 0, the fixed
 * value 0x96 at 0xB2, and either the boot logo or a matching complement
 * check. A prefix shorter than the header does not claim the format.
 */
export const hasGbaRomHeader = (prefix: Uint8Array): boolean => {
  if (prefix.length < GBA_HEADER_BYTES) return false;
  if (!isArmBranch(headerReader(prefix).u32(GBA_FIELD.entry))) return false;
  if (prefix[GBA_FIELD.fixedValue] !== GBA_FIXED_VALUE) return false;
  return (
    logoMatches(prefix) ||
    gbaComplementCheck(prefix) === prefix[GBA_FIELD.complement]
  );
};

export type GbaRomClaim =
  | { readonly state: "recognized" }
  | { readonly state: "refused"; readonly reason: string };

/**
 * Claim a GBA image once the entry branch and fixed value can be checked.
 * A file that ends before the header does is refused with the offset where
 * it ends, like a Game Boy image; a shorter prefix makes no claim.
 */
export const gbaRomRecognition = (
  prefix: Uint8Array,
  fileSize: number,
): GbaRomClaim | undefined => {
  if (prefix.length <= GBA_FIELD.fixedValue) return undefined;
  if (!isArmBranch(headerReader(prefix).u32(GBA_FIELD.entry))) return undefined;
  if (prefix[GBA_FIELD.fixedValue] !== GBA_FIXED_VALUE) return undefined;
  if (fileSize < GBA_HEADER_BYTES)
    return {
      state: "refused",
      reason: `GBA cartridge header ends at ${hex(GBA_HEADER_BYTES, 2)}; the file ends at offset ${hex(fileSize, 2)}`,
    };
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

/** The 32 MiB cartridge window at 0x08000000. */
const GBA_ROM_WINDOW_BYTES = 0x200_0000;

/**
 * Interpret a cartridge header. `header` holds the first
 * {@link GBA_MULTIBOOT_HEADER_END} bytes, or the whole file when it is
 * shorter. A logo or complement mismatch is reported, not refused.
 */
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
  // Every read below stays within the supplied bytes: fields past 0xC0 are
  // read only when the file reaches them.
  const reader = headerReader(header);
  const byte = (offset: number): number => reader.u8(offset);

  const entry = branchAt(reader, GBA_FIELD.entry);
  if (entry.target_offset === null)
    limitations.push(
      `The word at 0x00 is ${hex(entry.instruction, 8)}, not an ARM branch, so the entry point is unknown.`,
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
  // A missing field stays null instead of reading as zero.
  if (multiboot !== null && fileSize < GBA_MULTIBOOT_HEADER_END)
    limitations.push(
      `The multiboot fields run to ${hex(GBA_MULTIBOOT_HEADER_END, 2)}; the file ends at offset ${hex(fileSize, 2)}, so the fields past it are unknown.`,
    );

  const [titleStart, titleEnd] = GBA_FIELD.title;
  const [gameStart, gameEnd] = GBA_FIELD.gameCode;
  const [makerStart, makerEnd] = GBA_FIELD.makerCode;
  const fixedWidth = (bytes: Uint8Array): string =>
    Array.from(bytes, (value) =>
      value >= 0x20 && value <= 0x7e ? String.fromCharCode(value) : "?",
    ).join("");
  const metadata = {
    kind: "gba-rom",
    rom_bytes: fileSize,
    entry,
    nintendo_logo: logo,
    title_raw_hex: hexBytes(header.subarray(titleStart, titleEnd)),
    title: handheldText(header.subarray(titleStart, titleEnd)),
    game_code: fixedWidth(header.subarray(gameStart, gameEnd)),
    maker_code: fixedWidth(header.subarray(makerStart, makerEnd)),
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
