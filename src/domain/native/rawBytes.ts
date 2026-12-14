import {
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { z } from "zod";
import { byteToHex } from "../../kernel/byteToHex.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { bytePatternFields, validateBytePattern } from "./bytePattern.js";

/**
 * Raw file bytes are addressed by absolute offset into the file as stored on
 * disk. They are not program memory addresses: a loader-adjusted address in an
 * analyzed program (read_bytes, search_bytes) generally differs from the file
 * offset of the same byte.
 */

/** Buffered bytes and rendered text retained or materialized by one raw-byte call. */
export const RAW_BYTES_WORK_BUDGET: ParameterBudget = {
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
  default_value: 32 * 1024 * 1024,
  unit: "bytes",
};
const workBudget = parameterBudgetSchema(RAW_BYTES_WORK_BUDGET)
  .removeDefault()
  .optional()
  .describe(
    "Buffer and rendered-text budget in bytes (default 33554432). Raise max_work_bytes on the next call after a budget refusal; host heap and runtime representation limits remain separate.",
  );
/** Hex-dump lines kept before and after a match when context is requested. */
export const MAX_RAW_BYTE_CONTEXT_LINES = 8;
/** Largest page of matches one search_raw_bytes call returns. */
export const MAX_RAW_BYTE_MATCHES = 1000;
/** Bytes per hex-dump line. */
export const HEX_DUMP_LINE_BYTES = 16;

const offsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export const inspectRawBytesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema,
  offset: offsetSchema
    .default(0)
    .describe(
      "Absolute byte offset into the file on disk, not a memory address",
    ),
  length: z
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .describe("Bytes to read at the selected offset"),
  max_work_bytes: workBudget,
});

export const searchRawBytesInputSchema = z
  .strictObject({
    path: absoluteLocalPathStringSchema,
    pattern: bytePatternFields.pattern,
    mask: bytePatternFields.mask,
    max_work_bytes: workBudget,
    start_offset: offsetSchema
      .default(0)
      .describe("Absolute file offset where the scan starts (default 0)"),
    max_matches: z
      .number()
      .int()
      .min(1)
      .max(MAX_RAW_BYTE_MATCHES)
      .default(100)
      .describe(`Matches per page, 1 to ${String(MAX_RAW_BYTE_MATCHES)}`),
    context_lines: z
      .number()
      .int()
      .min(0)
      .max(MAX_RAW_BYTE_CONTEXT_LINES)
      .default(0)
      .describe(
        `Hex-dump lines shown before and after each match, 0 to ${String(MAX_RAW_BYTE_CONTEXT_LINES)}`,
      ),
  })
  .superRefine(validateBytePattern);

const artifactSchema = z.strictObject({
  path: z.string(),
  bytes: offsetSchema,
});

export const inspectRawBytesSchema = z.strictObject({
  artifact: artifactSchema,
  window: z.strictObject({ offset: offsetSchema, length: offsetSchema }),
  data_hex: z.string().regex(/^(?:[0-9a-f]{2})*$/u),
  hex_dump: z.string(),
  limitations: z.array(z.string()),
});
export type InspectRawBytes = z.infer<typeof inspectRawBytesSchema>;

export const searchRawBytesSchema = z.strictObject({
  artifact: artifactSchema,
  pattern_bytes: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
  start_offset: offsetSchema,
  matches: z
    .array(
      z.strictObject({ offset: offsetSchema, context: z.string().nullable() }),
    )
    .max(MAX_RAW_BYTE_MATCHES),
  complete: z.boolean(),
  next_offset: offsetSchema.nullable(),
  limitations: z.array(z.string()),
});
export type SearchRawBytes = z.infer<typeof searchRawBytesSchema>;

/**
 * Render bytes in xxd layout: eight-digit absolute offset, sixteen bytes in
 * four-hex-digit groups, then printable ASCII with `.` for everything else.
 * A short last line is padded so the ASCII column stays aligned.
 */
export const formatHexDump = (
  bytes: Uint8Array,
  baseOffset: number,
): string => {
  const hexWidth = (HEX_DUMP_LINE_BYTES / 2) * 5 - 1;
  const lines: string[] = [];
  for (let start = 0; start < bytes.length; start += HEX_DUMP_LINE_BYTES) {
    const line = bytes.subarray(start, start + HEX_DUMP_LINE_BYTES);
    const groups: string[] = [];
    let ascii = "";
    for (let index = 0; index < line.length; index += 2)
      groups.push(
        `${byteToHex(line[index]!)}${index + 1 < line.length ? byteToHex(line[index + 1]!) : ""}`,
      );
    for (const byte of line)
      ascii += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".";
    lines.push(
      `${(baseOffset + start).toString(16).padStart(8, "0")}: ${groups.join(" ").padEnd(hexWidth)}  ${ascii}`,
    );
  }
  return lines.join("\n");
};

/** Exact xxd text size without allocating or iterating over the selected bytes. */
export const hexDumpCodeUnits = (bytes: number, baseOffset: number): bigint => {
  if (bytes === 0) return 0n;
  const count = BigInt(bytes);
  const base = BigInt(baseOffset);
  const line = BigInt(HEX_DUMP_LINE_BYTES);
  const lines = (count + line - 1n) / line;
  const last = base + (lines - 1n) * line;
  let offsetCharacters = lines * 8n;
  for (let threshold = 16n ** 8n; threshold <= last; threshold *= 16n) {
    const first =
      threshold <= base ? 0n : (threshold - base + line - 1n) / line;
    offsetCharacters += lines - first;
  }
  // Each line has ": ", a padded 39-character hex column, two spaces, and ASCII.
  return offsetCharacters + lines * 43n + count + lines - 1n;
};
