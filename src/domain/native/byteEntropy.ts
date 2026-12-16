import { z } from "zod";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import {
  parameterBudgetLimit,
  type ParameterBudget,
} from "../parameterBudget.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";

const offsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
const entropySchema = z.number().min(0).max(8);

export const BYTE_ENTROPY_BLOCK_SIZE = {
  minimum: 256,
  maximum: 65536,
  default_value: 4096,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const MAX_BYTE_ENTROPY_BLOCKS = 32_768;

const smallestAdmittingBlockSize = (length: number): number => {
  let size: number = BYTE_ENTROPY_BLOCK_SIZE.minimum;
  while (Math.ceil(length / size) > MAX_BYTE_ENTROPY_BLOCKS) size *= 2;
  return size;
};

export const byteEntropyWindowLimit = (
  blockSize: number,
  length: number,
  omittedLength: number,
): AnalysisParameterLimit =>
  Math.ceil(length / BYTE_ENTROPY_BLOCK_SIZE.maximum) <= MAX_BYTE_ENTROPY_BLOCKS
    ? {
        ...parameterBudgetLimit(
          "block_size",
          BYTE_ENTROPY_BLOCK_SIZE,
          blockSize,
        ),
        required_value: smallestAdmittingBlockSize(length),
      }
    : parameterBudgetLimit(
        "length",
        {
          minimum: 0,
          maximum: MAX_BYTE_ENTROPY_BLOCKS * blockSize,
          default_value: omittedLength,
          unit: "bytes",
        },
        length,
      );

export const inspectByteEntropyInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to the file",
  ),
  block_size: z
    .number()
    .int()
    .min(BYTE_ENTROPY_BLOCK_SIZE.minimum)
    .max(BYTE_ENTROPY_BLOCK_SIZE.maximum)
    .refine(
      (value) => (value & (value - 1)) === 0,
      "Block size must be a power of two.",
    )
    .default(BYTE_ENTROPY_BLOCK_SIZE.default_value),
  offset: offsetSchema.default(0),
  length: offsetSchema.optional(),
});
const blockSchema = z.strictObject({
  offset: offsetSchema,
  length: offsetSchema,
  entropy: entropySchema,
});
const runSchema = z.strictObject({
  offset: offsetSchema,
  length: offsetSchema,
  classification: z.enum(["high", "low"]),
});
export const byteEntropySchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    bytes: offsetSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  block_size: z
    .number()
    .int()
    .min(BYTE_ENTROPY_BLOCK_SIZE.minimum)
    .max(BYTE_ENTROPY_BLOCK_SIZE.maximum),
  window: z.strictObject({ offset: offsetSchema, length: offsetSchema }),
  file_entropy: entropySchema,
  thresholds: z.strictObject({ high: entropySchema, low: entropySchema }),
  blocks: z.array(blockSchema),
  runs: z.array(runSchema),
  limitations: z.array(z.string()),
});
export type ByteEntropy = z.infer<typeof byteEntropySchema>;

const entropyTerm = (count: number, length: number): number => {
  const probability = count / length;
  return probability * Math.log2(probability);
};

export const entropyFromCounts = (
  counts: ArrayLike<number>,
  length: number,
  fileCounts?: Float64Array,
  terms?: Float64Array,
): number => {
  if (length === 0) return 0;
  let entropy = 0;
  for (let i = 0; i < counts.length; i++) {
    const count = counts[i] ?? 0;
    if (count > 0) {
      if (fileCounts !== undefined) fileCounts[i] = fileCounts[i]! + count;
      entropy -= terms?.[count] ?? entropyTerm(count, length);
    }
  }
  return Math.round(entropy * 10000) / 10000;
};

export const wholeFileByteCounts = (): Float64Array => new Float64Array(256);

export const countByteValues = (
  bytes: Uint8Array,
  counts: Float64Array,
): void => {
  const length = bytes.length;
  for (let index = 0; index < length; index += 1) {
    const key = bytes[index] as number;
    counts[key] = counts[key]! + 1;
  }
};

export const createBlockEntropyCalculator = (
  fileCounts: Float64Array,
  repeatedBlockSize?: number,
) => {
  const counts = wholeFileByteCounts();
  // The common low counts recur across blocks. Keep the table small and
  // compute higher counts and partial blocks from their actual lengths.
  const terms =
    repeatedBlockSize === undefined
      ? undefined
      : new Float64Array(Math.min(repeatedBlockSize, 256) + 1);
  if (terms !== undefined && repeatedBlockSize !== undefined)
    for (let count = 1; count < terms.length; count++)
      terms[count] = entropyTerm(count, repeatedBlockSize);
  return (bytes: Uint8Array): number => {
    counts.fill(0);
    countByteValues(bytes, counts);
    return entropyFromCounts(
      counts,
      bytes.length,
      fileCounts,
      bytes.length === repeatedBlockSize ? terms : undefined,
    );
  };
};

export const computeBlockEntropy = (bytes: Uint8Array): number => {
  const counts = wholeFileByteCounts();
  countByteValues(bytes, counts);
  return entropyFromCounts(counts, bytes.length);
};

export const mergeEntropyRuns = (
  blocks: readonly ByteEntropy["blocks"][number][],
  thresholds: ByteEntropy["thresholds"],
): ByteEntropy["runs"] => {
  const runs: ByteEntropy["runs"] = [];
  for (const block of blocks) {
    const classification =
      block.entropy >= thresholds.high
        ? "high"
        : block.entropy <= thresholds.low
          ? "low"
          : null;
    if (classification === null || block.length === 0) continue;
    const previous = runs.at(-1);
    if (
      previous?.classification === classification &&
      previous.offset + previous.length === block.offset
    )
      previous.length += block.length;
    else
      runs.push({ offset: block.offset, length: block.length, classification });
  }
  return runs;
};
