import { z } from "zod";

import { knownCoverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const safeCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const rangeSchema = z.strictObject({ offset: uint, bytes: uint });

export const MAX_CANONICALIZE_FILE_BYTES = 536870912;
export const DEFAULT_CANONICALIZE_FILE_BYTES = 67108864;
const CANONICALIZE_BUDGETS = {
  max_file_bytes: {
    minimum: 64,
    maximum: MAX_CANONICALIZE_FILE_BYTES,
    default_value: DEFAULT_CANONICALIZE_FILE_BYTES,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;
export const canonicalizeBudgetLimit =
  parameterBudgetLimitFor(CANONICALIZE_BUDGETS);
export const MAX_CANONICALIZE_FACTS = 4096;
export const DEFAULT_CANONICALIZE_FACTS = 128;
export const MAX_CANONICALIZE_DEPTH = 1000;
export const DEFAULT_CANONICALIZE_DEPTH = 32;
export const CANONICALIZE_SAMPLE_UNITS = 96;

export const CANONICALIZE_REQUESTED_FORMATS = [
  "auto",
  "wasm",
  "asar",
  "json",
] as const;
export type CanonicalizeRequestedFormat =
  (typeof CANONICALIZE_REQUESTED_FORMATS)[number];

export const CANONICALIZE_DETECTED_FORMATS = [
  "wasm",
  "asar",
  "json",
  "unknown",
] as const;
export type CanonicalizeDetectedFormat =
  (typeof CANONICALIZE_DETECTED_FORMATS)[number];

export const CANONICALIZE_FACT_CLASSES = [
  "behavior-relevant",
  "non-semantic-padding",
  "decoy-unreachable",
  "unverified",
] as const;

export const canonicalizeFactSchema = z.strictObject({
  collection: z.string().min(1),
  name: z.string().nullable(),
  classification: z.enum(CANONICALIZE_FACT_CLASSES),
  bytes: safeCount,
  location: rangeSchema.nullable(),
  sha256: digestSchema.nullable(),
  value_sha256: digestSchema.nullish(),
  sample: z.string().nullable(),
  detail: z.string().nullable(),
});
export type CanonicalizeFact = z.infer<typeof canonicalizeFactSchema>;

export const canonicalizeReductionSchema = z.strictObject({
  collection: z.string().min(1),
  examined: safeCount,
  retained: safeCount,
  collapsed: safeCount,
  collapsed_bytes: safeCount,
  group_sha256: digestSchema.nullable(),
  basis: z.string().min(1),
});
export type CanonicalizeReduction = z.infer<typeof canonicalizeReductionSchema>;

export const canonicalizeCoverageSchema = z.strictObject({
  status: knownCoverageStatusSchema,
  examined: safeCount,
  total: safeCount.nullable(),
  truncated: z.boolean(),
});

export const canonicalizeArtifactInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a selected local artifact to canonicalize",
  ),
  format: z
    .enum(CANONICALIZE_REQUESTED_FORMATS)
    .default("auto")
    .describe(
      "Normalizer selection; auto recognizes WASM, Electron .asar or structured JSON from the bytes",
    ),
  max_file_bytes: parameterBudgetSchema(
    CANONICALIZE_BUDGETS.max_file_bytes,
  ).describe(
    "Maximum stable artifact bytes to read (default 64 MiB); bounds the pass's own memory against inflated inputs",
  ),
  max_facts: z
    .number()
    .int()
    .min(1)
    .max(MAX_CANONICALIZE_FACTS)
    .default(DEFAULT_CANONICALIZE_FACTS)
    .describe(
      "Maximum exemplar facts retained per collection before the remainder is collapsed to counts and a digest",
    ),
  max_depth: z
    .number()
    .int()
    .min(1)
    .max(MAX_CANONICALIZE_DEPTH)
    .default(DEFAULT_CANONICALIZE_DEPTH)
    .describe(
      "Maximum behavior-relevant structural depth to descend; deeper nesting is collapsed and marked truncated",
    ),
});
export type CanonicalizeArtifactInput = z.infer<
  typeof canonicalizeArtifactInputSchema
>;

export const canonicalizeArtifactSchema = z
  .strictObject({
    artifact: z.strictObject({
      path: z.string().min(1),
      sha256: digestSchema,
      bytes: uint,
    }),
    requested_format: z.enum(CANONICALIZE_REQUESTED_FORMATS),
    detected_format: z.enum(CANONICALIZE_DETECTED_FORMATS),
    normalizer: z.string().min(1),
    core: z.array(canonicalizeFactSchema),
    collapsed: z.array(canonicalizeFactSchema),
    reductions: z.array(canonicalizeReductionSchema),
    coverage: canonicalizeCoverageSchema,
    limitations: z.array(z.string()),
  })
  .superRefine((value, context) => {
    const within = (fact: CanonicalizeFact, index: number, key: string) => {
      if (fact.location === null) return;
      if (fact.location.offset + fact.location.bytes > value.artifact.bytes)
        context.addIssue({
          code: "custom",
          path: [key, index, "location"],
          message: "Fact location range exceeds the selected artifact bytes.",
        });
    };
    value.core.forEach((fact, index) => within(fact, index, "core"));
    value.collapsed.forEach((fact, index) => within(fact, index, "collapsed"));
    if (
      value.coverage.total !== null &&
      value.coverage.examined > value.coverage.total
    )
      context.addIssue({
        code: "custom",
        path: ["coverage", "examined"],
        message: "Examined count exceeds the reported total.",
      });
  });
export type CanonicalizeArtifact = z.infer<typeof canonicalizeArtifactSchema>;
