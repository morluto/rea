import { z } from "zod";
import { absoluteLocalPathStringSchema } from "../localPath.js";

/**
 * Raw file bytes are addressed by absolute offset into the file as stored on
 * disk. They are not program memory addresses: a loader-adjusted address in an
 * analyzed program (read_bytes, search_bytes) generally differs from the file
 * offset of the same byte.
 */

/** Largest slice one read_file_bytes call can return. Whole-file dumps stay unsupported. */
export const MAX_FILE_BYTES_LENGTH = 4096;

const offsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const readFileBytesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to the file",
  ),
  offset: offsetSchema
    .default(0)
    .describe(
      "Absolute byte offset into the file on disk, not a memory address",
    ),
  length: z
    .number()
    .int()
    .min(1)
    .max(MAX_FILE_BYTES_LENGTH)
    .describe(`Bytes to read, 1 to ${String(MAX_FILE_BYTES_LENGTH)}`),
  expected_sha256: sha256Schema
    .optional()
    .describe(
      "Reject the read when the file's current SHA-256 differs, so a changed file is never reported against a stale digest",
    ),
});

export const readFileBytesSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    bytes: offsetSchema,
    sha256: sha256Schema,
  }),
  window: z.strictObject({ offset: offsetSchema, length: offsetSchema }),
  data_hex: z.string().regex(/^(?:[0-9a-f]{2})*$/u),
  ascii: z.string(),
  complete: z.boolean(),
  next_offset: offsetSchema.nullable(),
  limitations: z.array(z.string()),
});
export type ReadFileBytes = z.infer<typeof readFileBytesSchema>;

/**
 * Printable ASCII for one byte window: printable characters kept, every other
 * byte rendered as `.`. Offsets come from `window` and `data_hex`.
 */
export const printableAscii = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes)
    text += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".";
  return text;
};
