import { z } from "zod";

import { offset, uint16, uint32, uint8 } from "./primitives.js";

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

export const GAME_BOY_CARTRIDGE_FEATURES = [
  "ram",
  "battery",
  "timer",
  "rumble",
  "sensor",
] as const;

export const gameBoyRomMetadataSchema = z.strictObject({
  kind: z.literal("game-boy-rom"),
  rom_bytes: offset,
  entry_hex: z.string().regex(/^[0-9a-f]{8}$/u),
  entry_jump_target: uint16.nullable(),
  nintendo_logo: z.enum(HANDHELD_LOGO_STATUSES),
  title_raw_hex: z.string().regex(/^[0-9a-f]{32}$/u),
  title: z.string().max(16),
  manufacturer_code: z.string().length(4).nullable(),
  cgb_flag: uint8,
  cgb: z.enum(["none", "compatible", "required", "other"]),
  sgb_flag: uint8,
  sgb_supported: z.boolean(),
  cartridge_type: uint8,
  mapper: z.enum(GAME_BOY_MAPPERS).nullable(),
  features: z.array(z.enum(GAME_BOY_CARTRIDGE_FEATURES)),
  rom_size_code: uint8,
  declared_rom_bytes: offset.nullable(),
  ram_size_code: uint8,
  declared_ram_bytes: offset.nullable(),
  destination_code: uint8,
  destination: z.enum(["japan", "overseas"]).nullable(),
  old_licensee_code: uint8,
  new_licensee_code: z.string().length(2),
  version: uint8,
  header_checksum: checksumSchema(uint8),
  global_checksum: checksumSchema(uint16),
});
export type GameBoyRomMetadata = z.infer<typeof gameBoyRomMetadataSchema>;

export const gameBoyRomEntryMetadataSchema = z.strictObject({
  kind: z.literal("game-boy-rom-entry"),
  role: z.enum(["header", "program"]),
});
export type GameBoyRomEntryMetadata = z.infer<
  typeof gameBoyRomEntryMetadataSchema
>;

const armBranchSchema = z.strictObject({
  instruction: uint32,
  target_offset: offset.nullable(),
});

const gbaMultibootSchema = z.strictObject({
  ram_entry: armBranchSchema,
  boot_mode: uint8.nullable(),
  slave_id: uint8.nullable(),
  joybus_entry: armBranchSchema.nullable(),
});

export const gbaRomMetadataSchema = z.strictObject({
  kind: z.literal("gba-rom"),
  rom_bytes: offset,
  entry: armBranchSchema,
  nintendo_logo: z.enum(["match", "mismatch"]),
  title_raw_hex: z.string().regex(/^[0-9a-f]{24}$/u),
  title: z.string().max(12),
  game_code: z.string().length(4),
  maker_code: z.string().length(2),
  fixed_value: uint8,
  unit_code: uint8,
  device_type: uint8,
  software_version: uint8,
  complement_check: checksumSchema(uint8),
  multiboot_layout: z.enum(["possible", "not-applicable"]),
  multiboot: gbaMultibootSchema.nullable(),
});
export type GbaRomMetadata = z.infer<typeof gbaRomMetadataSchema>;

export const gbaRomEntryMetadataSchema = z.strictObject({
  kind: z.literal("gba-rom-entry"),
  role: z.enum(["header", "program"]),
});
export type GbaRomEntryMetadata = z.infer<typeof gbaRomEntryMetadataSchema>;
