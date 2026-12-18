import { z } from "zod";
import {
  fileOffsetSchema,
  inspectFileStringsInputSchema,
} from "./fileStrings.js";

export const MAX_FILE_BYTES_WINDOW = 4096;

export const inspectFileBytesInputSchema = z.strictObject({
  path: inspectFileStringsInputSchema.shape.path,
  offset: fileOffsetSchema.default(0),
  length: z
    .number()
    .int()
    .min(1)
    .max(MAX_FILE_BYTES_WINDOW)
    .describe("Bytes to read from offset"),
  expected_sha256: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .optional()
    .describe(
      "SHA-256 of the whole file from an earlier result; the read fails if the file no longer matches",
    ),
});

export const fileBytesSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    bytes: fileOffsetSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  window: z.strictObject({
    offset: fileOffsetSchema,
    length: fileOffsetSchema,
  }),
  hex: z.string().regex(/^(?:[a-f0-9]{2})*$/),
  ascii: z.string(),
  next_offset: fileOffsetSchema.nullable(),
  limitations: z.array(z.string()),
});
export type FileBytes = z.infer<typeof fileBytesSchema>;

export const asciiOfBytes = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) =>
    byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".",
  ).join("");
