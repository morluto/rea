import { z } from "zod";

import { offset, uint16, uint32, uint8 } from "./primitives.js";

/**
 * Whether stored logo bytes equal the boot logo the console's boot ROM
 * compares. REA compares SHA-256 digests and carries no logo bytes.
 * `top-half` is a Game Boy header whose first 24 logo bytes match and whose
 * last 24 do not: the Game Boy Color boot ROM compares only the first half.
 */
export const HANDHELD_LOGO_STATUSES = [
  "match",
  "top-half",
  "mismatch",
] as const;

const checksumSchema = (value: typeof uint8 | typeof uint16) =>
  z.strictObject({
    status: z.enum(["match", "mismatch"]),
    declared: value,
    computed: value,
  });

/** Memory bank controller named by the Game Boy cartridge type byte. */
export const GAME_BOY_MAPPERS = [
  "none",
  "mbc1",
  "mbc2",
  "mmm01",
  "mbc3",
  "mbc4",
  "mbc5",
  "mbc6",
  "mbc7",
  "pocket-camera",
  "tama5",
  "huc3",
  "huc1",
] as const;

/** Cartridge hardware the type byte declares beside the mapper. */
export const GAME_BOY_CARTRIDGE_FEATURES = [
  "ram",
  "battery",
  "timer",
  "rumble",
  "sensor",
] as const;

/**
 * Game Boy and Game Boy Color cartridge header at 0x100..0x150. Title bytes
 * stay in `title_raw_hex`; `title` keeps printable ASCII before the first NUL
 * and replaces other bytes with `?`.
 */
export const gameBoyRomMetadataSchema = z.strictObject({
  kind: z.literal("game-boy-rom"),
  rom_bytes: offset,
  /** The four bytes at 0x100, where the boot ROM hands over. */
  entry_hex: z.string().regex(/^[0-9a-f]{8}$/u),
  /** Target of a `JP a16` at 0x100 or 0x101 (after a `NOP`); null otherwise. */
  entry_jump_target: uint16.nullable(),
  nintendo_logo: z.enum(HANDHELD_LOGO_STATUSES),
  /** The 16 bytes at 0x134..0x144, including the CGB flag byte. */
  title_raw_hex: z.string().regex(/^[0-9a-f]{32}$/u),
  title: z.string().max(16),
  /**
   * Four uppercase letters or digits at 0x13F when the CGB flag is set; null
   * when those bytes are part of an older title.
   */
  manufacturer_code: z.string().length(4).nullable(),
  cgb_flag: uint8,
  /** `compatible` is 0x80, `required` is 0xC0, `none` has bit 7 clear. */
  cgb: z.enum(["none", "compatible", "required", "other"]),
  sgb_flag: uint8,
  /** SGB functions need flag 0x03 and old licensee code 0x33. */
  sgb_supported: z.boolean(),
  cartridge_type: uint8,
  /** Null when the type byte is outside the documented table. */
  mapper: z.enum(GAME_BOY_MAPPERS).nullable(),
  features: z.array(z.enum(GAME_BOY_CARTRIDGE_FEATURES)),
  rom_size_code: uint8,
  /** 32 KiB shifted by the size code (0x00..0x08); null otherwise. */
  declared_rom_bytes: offset.nullable(),
  ram_size_code: uint8,
  /** Null for code 0x01 and codes outside the documented table. */
  declared_ram_bytes: offset.nullable(),
  destination_code: uint8,
  destination: z.enum(["japan", "overseas"]).nullable(),
  old_licensee_code: uint8,
  /** Two characters at 0x144; meaningful when the old code is 0x33. */
  new_licensee_code: z.string().length(2),
  version: uint8,
  header_checksum: checksumSchema(uint8),
  global_checksum: checksumSchema(uint16),
});
export type GameBoyRomMetadata = z.infer<typeof gameBoyRomMetadataSchema>;

/** One stored range of a Game Boy ROM: the header or the whole image. */
export const gameBoyRomEntryMetadataSchema = z.strictObject({
  kind: z.literal("game-boy-rom-entry"),
  role: z.enum(["header", "program"]),
});
export type GameBoyRomEntryMetadata = z.infer<
  typeof gameBoyRomEntryMetadataSchema
>;

const armBranchSchema = z.strictObject({
  /** The little-endian word as stored. */
  instruction: uint32,
  /** File offset the ARM `B` reaches; null when the word is not `B` (always). */
  target_offset: offset.nullable(),
});

/** The multiboot fields at 0xC0..0xE4, read when they could apply. */
const gbaMultibootSchema = z.strictObject({
  ram_entry: armBranchSchema,
  /** Null when the file ends before the field. */
  boot_mode: uint8.nullable(),
  slave_id: uint8.nullable(),
  joybus_entry: armBranchSchema.nullable(),
});

/**
 * Game Boy Advance cartridge header at 0x00..0xC0. Text fields keep printable
 * ASCII before the first NUL and replace other bytes with `?`.
 */
export const gbaRomMetadataSchema = z.strictObject({
  kind: z.literal("gba-rom"),
  rom_bytes: offset,
  entry: armBranchSchema,
  nintendo_logo: z.enum(["match", "mismatch"]),
  title_raw_hex: z.string().regex(/^[0-9a-f]{24}$/u),
  title: z.string().max(12),
  game_code: z.string().length(4),
  maker_code: z.string().length(2),
  /** Must be 0x96. */
  fixed_value: uint8,
  unit_code: uint8,
  device_type: uint8,
  software_version: uint8,
  complement_check: checksumSchema(uint8),
  /**
   * `possible` when the file fits the 256 KiB of work RAM a multiboot image
   * loads into and the word at 0xC0 is an ARM `B`. Nothing in the header
   * states which way the image is booted.
   */
  multiboot_layout: z.enum(["possible", "not-applicable"]),
  multiboot: gbaMultibootSchema.nullable(),
});
export type GbaRomMetadata = z.infer<typeof gbaRomMetadataSchema>;

/** One stored range of a GBA ROM: the header or the whole image. */
export const gbaRomEntryMetadataSchema = z.strictObject({
  kind: z.literal("gba-rom-entry"),
  role: z.enum(["header", "program"]),
});
export type GbaRomEntryMetadata = z.infer<typeof gbaRomEntryMetadataSchema>;
