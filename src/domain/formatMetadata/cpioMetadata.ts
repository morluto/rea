import { z } from "zod";

import { CPIO_FILE_TYPES } from "../cpioFormat.js";
import { offset, uint32 } from "./primitives.js";

/** What the record walk observed about the buffer, independent of member bytes. */
export const cpioMetadataSchema = z.strictObject({
  kind: z.literal("cpio"),
  /** Header magics seen: `newc` (070701) and `crc` (070702). */
  variants: z.array(z.enum(["newc", "crc"])),
  /** Archives read, each ended by its own trailer record or by the stop. */
  archive_count: offset,
  /** Headers read, including trailers and the root `.` record. */
  record_count: offset,
  /**
   * `trailer`: the last archive ended with a trailer and only zero padding or
   * end of file followed. `trailing-data`: other bytes follow a trailer.
   * `eof`: the file ended at a record boundary without a trailer.
   * `malformed`, `truncated` and `limit` stopped the walk.
   */
  end_state: z.enum([
    "trailer",
    "trailing-data",
    "eof",
    "malformed",
    "truncated",
    "limit",
  ]),
  /** Offset of the last trailer's end, of the stop, or of trailing data. */
  end_offset: offset,
});
export type CpioMetadata = z.infer<typeof cpioMetadataSchema>;

/** One header's stored fields. Numeric fields are the stored hex values. */
export const cpioEntryMetadataSchema = z.strictObject({
  kind: z.literal("cpio-entry"),
  /** Zero-based position of the archive in a buffer of concatenated archives. */
  archive_index: offset,
  header_offset: offset,
  data_offset: offset,
  /** The stored name, before a leading `/` or `./` is dropped. */
  source_path: z.string(),
  file_type: z.enum(CPIO_FILE_TYPES),
  /** Permission bits, including set-ID and sticky bits. */
  mode: z.int().min(0).max(0o7777),
  uid: uint32,
  gid: uint32,
  nlink: uint32,
  /** Seconds since the epoch, as stored (unsigned). */
  mtime: uint32,
  ino: uint32,
  dev_major: uint32,
  dev_minor: uint32,
  rdev_major: uint32,
  rdev_minor: uint32,
  /** Bytes stored in this record, before 4-byte padding. */
  file_size: uint32,
  /** The `crc` variant's checksum field; `newc` writers store zero. */
  check: uint32,
  /**
   * For a hard-link record that stores no bytes, the data offset of the
   * record in the same archive that stores the shared bytes.
   */
  link_data_offset: offset.exactOptional(),
});
export type CpioEntryMetadata = z.infer<typeof cpioEntryMetadataSchema>;
