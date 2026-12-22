import { z } from "zod";

import { offset, uint32, uint8 } from "./primitives.js";

export const gameMakerDataMetadataSchema = z.strictObject({
  kind: z.literal("gamemaker-data"),
  file_bytes: offset,
  form_bytes: uint32,
  chunk_count: offset,
  bytecode_version: uint8,
  debugger_disabled: z.boolean(),
  file_name: z.string().nullable(),
  configuration: z.string().nullable(),
  name: z.string().nullable(),
  display_name: z.string().nullable(),
  game_id: uint32,
  version: z.strictObject({
    major: uint32,
    minor: uint32,
    release: uint32,
    build: uint32,
  }),
  window: z.strictObject({ width: uint32, height: uint32 }),
  info_flags: uint32,
  timestamp: z.string().regex(/^\d+$/u),
  steam_app_id: z.int().min(-0x8000_0000).max(0x7fff_ffff),
  string_count: uint32.nullable(),
});
export type GameMakerDataMetadata = z.infer<typeof gameMakerDataMetadataSchema>;

export const gameMakerDataEntryMetadataSchema = z.strictObject({
  kind: z.literal("gamemaker-data-entry"),
  index: offset,
  name: z.string().length(4),
  declared_bytes: uint32,
});
export type GameMakerDataEntryMetadata = z.infer<
  typeof gameMakerDataEntryMetadataSchema
>;
