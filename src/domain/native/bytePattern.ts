import { hexDigitValue } from "../../kernel/hexDigitValue.js";
import { z } from "zod";
import { addressCoordinate } from "./addressCoordinate.js";
import { AnalysisInputError } from "../analysisErrorCore.js";
import { err, ok, type Result } from "../result.js";

/** Canonical byte-pattern rules shared with tool guidance. */
export const BYTE_PATTERN_RULES = {
  pattern:
    "`pattern` must use complete hexadecimal byte pairs or ?? wildcards, with whitespace only between pairs.",
  mask: "`mask` must use complete hexadecimal byte pairs, with whitespace only between pairs.",
  maskLength: "`mask` must contain the same number of bytes as `pattern`.",
  constrained:
    "`pattern` must constrain at least one bit after applying `mask`.",
} as const;

export const BYTE_PATTERN_INPUT_GUIDANCE =
  Object.values(BYTE_PATTERN_RULES).join(" ");

/** Maximum matches delivered by one byte-search page. */
export const MAX_BYTE_SEARCH_MATCHES = 1000;

/**
 * Every byte needs two characters. Keep grammar in the linear parser to avoid
 * regexp stack growth. Portable schemas may widen non-ASCII whitespace;
 * canonical validation still enforces the exact alphabet.
 */
export const bytePatternFields = {
  pattern: z
    .string()
    .min(2, { abort: true })
    .regex(/^[0-9A-Fa-f?\s]+$/u, {
      error: "Use hexadecimal byte pairs or ?? wildcards",
      abort: true,
    })
    .describe(
      "Hexadecimal byte pairs or ?? whole-byte wildcards, with optional whitespace between complete pairs; no leading or trailing whitespace. At least one bit must be constrained after applying the mask.",
    ),
  mask: z
    .string()
    .min(2, { abort: true })
    .regex(/^[0-9A-Fa-f\s]+$/u, {
      error: "Use hexadecimal mask byte pairs",
      abort: true,
    })
    .optional()
    .describe(
      "Hexadecimal mask byte pairs, with optional whitespace between complete pairs; no leading or trailing whitespace. Must contain the same number of bytes as pattern.",
    ),
};

const readBytePair = (
  value: string,
  offset: number,
): number | "wildcard" | undefined => {
  if (value[offset] === "?" && value[offset + 1] === "?") return "wildcard";
  const high = hexDigitValue(value.charCodeAt(offset));
  const low = hexDigitValue(value.charCodeAt(offset + 1));
  return high < 0 || low < 0 ? undefined : high * 16 + low;
};

const nextPairOffset = (value: string, offset: number): number => {
  const end = offset + 2;
  let next = end;
  while (next < value.length && /\s/u.test(value[next]!)) next += 1;
  return next === value.length && next !== end ? -1 : next;
};

const countBytePairs = (
  value: string,
  field: "pattern" | "mask",
): number | undefined => {
  let count = 0;
  for (let offset = 0; offset < value.length;) {
    const byte = readBytePair(value, offset);
    if (byte === undefined || (field === "mask" && byte === "wildcard"))
      return undefined;
    count += 1;
    offset = nextPairOffset(value, offset);
    if (offset < 0) return undefined;
  }
  return count === 0 ? undefined : count;
};

/** Validate without materializing byte arrays or using size-dependent regexes. */
const validateBytePatternValue = (
  pattern: string,
  mask?: string,
): Result<null, AnalysisInputError> => {
  const invalid = (field: string, message: string) =>
    err(
      new AnalysisInputError("search_bytes", undefined, [
        { path: [field], reason: "invalid_value", message },
      ]),
    );
  const patternCount = countBytePairs(pattern, "pattern");
  if (patternCount === undefined)
    return invalid("pattern", BYTE_PATTERN_RULES.pattern);
  const maskCount =
    mask === undefined ? undefined : countBytePairs(mask, "mask");
  if (mask !== undefined && maskCount === undefined)
    return invalid("mask", BYTE_PATTERN_RULES.mask);
  if (maskCount !== undefined && maskCount !== patternCount)
    return invalid("mask", BYTE_PATTERN_RULES.maskLength);
  let patternOffset = 0;
  let maskOffset = 0;
  for (let index = 0; index < patternCount; index += 1) {
    const byte = readBytePair(pattern, patternOffset);
    const selected = mask === undefined ? 255 : readBytePair(mask, maskOffset);
    if (
      typeof byte === "number" &&
      typeof selected === "number" &&
      selected !== 0
    )
      return ok(null);
    patternOffset = nextPairOffset(pattern, patternOffset);
    if (mask !== undefined) maskOffset = nextPairOffset(mask, maskOffset);
  }
  return invalid("pattern", BYTE_PATTERN_RULES.constrained);
};

/** Count an already validated pattern with the same grammar used by its decoder. */
export const bytePatternByteLength = (pattern: string): number =>
  countBytePairs(pattern, "pattern") ?? 0;

/**
 * Decode an already validated pattern into value and mask bytes, reading pairs
 * with the same helpers as the validator. Wildcards select no bits and the
 * value is stored pre-masked, so a byte matches when `(byte & mask) === value`.
 */
export const decodeBytePattern = (value: {
  pattern: string;
  mask?: string | undefined;
}): { readonly value: Uint8Array; readonly mask: Uint8Array } => {
  const count = bytePatternByteLength(value.pattern);
  const values = new Uint8Array(count);
  const masks = new Uint8Array(count);
  let index = 0;
  let patternOffset = 0;
  let maskOffset = 0;
  while (patternOffset >= 0 && patternOffset < value.pattern.length) {
    const byte = readBytePair(value.pattern, patternOffset);
    const selected =
      value.mask === undefined ? 255 : readBytePair(value.mask, maskOffset);
    const mask =
      typeof byte === "number" && typeof selected === "number" ? selected : 0;
    values[index] = typeof byte === "number" ? byte & mask : 0;
    masks[index] = mask;
    index += 1;
    patternOffset = nextPairOffset(value.pattern, patternOffset);
    if (value.mask !== undefined)
      maskOffset = nextPairOffset(value.mask, maskOffset);
  }
  return { value: values, mask: masks };
};

/** Shared semantic validation for public and provider inputs. */
export const validateBytePattern = (
  value: { pattern: string; mask?: string | undefined },
  context: z.RefinementCtx,
): void => {
  const parsed = validateBytePatternValue(value.pattern, value.mask);
  if (!parsed.ok)
    for (const issue of parsed.error.issues)
      context.addIssue({
        code: "custom",
        path: [...issue.path],
        message: issue.message ?? "Invalid byte pattern",
      });
};

const coverageBlock = z
  .strictObject({
    segment: z.string(),
    start: z.string(),
    end: z.string(),
    bytes: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .superRefine((value, context) => {
    const start = addressCoordinate(value.start);
    const end = addressCoordinate(value.end);
    if (
      start === null ||
      end === null ||
      start.space !== end.space ||
      start.offset > end.offset ||
      end.offset - start.offset + 1n !== BigInt(value.bytes)
    )
      context.addIssue({
        code: "custom",
        message:
          "Byte coverage must equal its inclusive address range in one space",
      });
  });

/** Inclusive page coverage; match segment and file offset identify its start. */
export const byteSearchResultSchema = z
  .strictObject({
    matches: z
      .array(
        z.strictObject({
          address: z.string(),
          segment: z
            .string()
            .describe("Memory block containing the match start."),
          file_offset: z
            .int()
            .nonnegative()
            .max(Number.MAX_SAFE_INTEGER)
            .nullable()
            .describe(
              "Source file offset of the match start, not a guarantee of a contiguous file span.",
            ),
          procedure: z
            .strictObject({ address: z.string(), name: z.string() })
            .nullable(),
        }),
      )
      .max(MAX_BYTE_SEARCH_MATCHES),
    searched: z.strictObject({
      blocks: z.array(coverageBlock),
      bytes: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      skipped_uninitialized: z.array(coverageBlock),
      skipped_not_loaded: z
        .array(coverageBlock)
        .describe(
          "Unloaded blocks skipped by an unbounded search, including unloaded overlays.",
        ),
      skipped_overlays: z
        .array(coverageBlock)
        .describe(
          "Loaded overlay blocks skipped by an unbounded search; select their address space with a bound.",
        ),
    }),
    complete: z
      .boolean()
      .describe(
        "No further matches remain in the eligible selection; skipped blocks were not searched.",
      ),
    next_cursor: z.string().min(1).nullable(),
  })
  .superRefine((value, context) => {
    if (
      value.complete !== (value.next_cursor === null) ||
      value.searched.bytes !==
        value.searched.blocks.reduce((sum, block) => sum + block.bytes, 0)
    )
      context.addIssue({
        code: "custom",
        message: "Byte search coverage and continuation disagree",
      });
    const ranges = value.searched.blocks.map((block) => ({
      segment: block.segment,
      start: addressCoordinate(block.start),
      end: addressCoordinate(block.end),
    }));
    for (const [index, match] of value.matches.entries()) {
      const address = addressCoordinate(match.address);
      if (
        address === null ||
        !ranges.some(
          (range) =>
            range.segment === match.segment &&
            range.start !== null &&
            range.end !== null &&
            range.start.space === address.space &&
            range.end.space === address.space &&
            range.start.offset <= address.offset &&
            address.offset <= range.end.offset,
        )
      )
        context.addIssue({
          code: "custom",
          path: ["matches", index, "address"],
          message:
            "Byte match must lie within reported searched coverage in the same segment and address space",
        });
    }
  });
