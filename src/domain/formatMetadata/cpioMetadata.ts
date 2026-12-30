import { z } from "zod";

import { CPIO_FILE_TYPES } from "../cpioFormat.js";
import { offset, uint32 } from "./primitives.js";

export const cpioMetadataSchema = z.strictObject({
  kind: z.literal("cpio"),
  variants: z.array(z.enum(["newc", "crc"])),
  archive_count: offset,
  record_count: offset,
  end_state: z.enum([
    "trailer",
    "trailing-data",
    "eof",
    "malformed",
    "truncated",
    "limit",
  ]),
  end_offset: offset,
});
export type CpioMetadata = z.infer<typeof cpioMetadataSchema>;

export const cpioEntryMetadataSchema = z.strictObject({
  kind: z.literal("cpio-entry"),
  archive_index: offset,
  header_offset: offset,
  data_offset: offset,
  source_path: z.string(),
  file_type: z.enum(CPIO_FILE_TYPES),
  mode: z.int().min(0).max(0o7777),
  uid: uint32,
  gid: uint32,
  nlink: uint32,
  mtime: uint32,
  ino: uint32,
  dev_major: uint32,
  dev_minor: uint32,
  rdev_major: uint32,
  rdev_minor: uint32,
  file_size: uint32,
  check: uint32,
  link_data_offset: offset.exactOptional(),
});
export type CpioEntryMetadata = z.infer<typeof cpioEntryMetadataSchema>;
