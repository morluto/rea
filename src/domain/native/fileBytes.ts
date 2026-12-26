import { z } from "zod";
import { MINIMUM_RESPONSE_BYTES } from "../analysisResourceLimits.js";
import {
  fileOffsetSchema,
  inspectFileStringsInputSchema,
} from "./fileStrings.js";

const FILE_BYTES_ENVELOPE_RESERVE_BYTES = 64 * 1024;
const FILE_BYTES_HEX_RESPONSE_CHARACTERS = 4;
const FILE_BYTES_ESCAPED_ASCII_RESPONSE_CHARACTERS = 6;
const FILE_BYTES_RESPONSE_CHARACTERS_PER_BYTE =
  FILE_BYTES_HEX_RESPONSE_CHARACTERS +
  FILE_BYTES_ESCAPED_ASCII_RESPONSE_CHARACTERS;

export const MAX_FILE_BYTES_WINDOW = Math.floor(
  (MINIMUM_RESPONSE_BYTES - FILE_BYTES_ENVELOPE_RESERVE_BYTES) /
    FILE_BYTES_RESPONSE_CHARACTERS_PER_BYTE,
);

export const FILE_BYTES_CONTINUATION = `length is at most ${String(MAX_FILE_BYTES_WINDOW)} bytes; read a longer range as consecutive calls, each starting at the returned next_offset.`;

export const inspectFileBytesInputSchema = z.strictObject({
  path: inspectFileStringsInputSchema.shape.path,
  offset: fileOffsetSchema.default(0),
  length: z
    .number()
    .int()
    .min(1)
    .max(MAX_FILE_BYTES_WINDOW, { message: FILE_BYTES_CONTINUATION })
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

export const asciiOfBytes = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) =>
    byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".",
  ).join("");
