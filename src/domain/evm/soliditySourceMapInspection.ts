import { z } from "zod";

import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import {
  soliditySourceBindingSchema,
  soliditySourceMapDecodingSchema,
} from "./soliditySourceMap.js";

const BUDGETS = {
  max_artifact_bytes: {
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 64 * 1024 * 1024,
    unit: "bytes",
  },
  max_source_bytes: {
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 4 * 1024 * 1024,
    unit: "bytes",
  },
  max_snippet_bytes: {
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 240,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;

export const soliditySourceMapBudgetLimit = parameterBudgetLimitFor(BUDGETS);

const codeKindSchema = z.enum(["creation", "deployed"]);

export const mapSoliditySourceInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to a caller-selected solc Standard JSON output file",
  ),
  expected_sha256: digestSchema
    .optional()
    .describe(
      "SHA-256 of the exact full compiler output from a trusted build record",
    ),
  source_unit: z
    .string()
    .min(1)
    .describe("Source unit name exactly as it appears under contracts"),
  contract: z.string().min(1).describe("Contract name in that source unit"),
  code: codeKindSchema.describe(
    "creation reads evm.bytecode; deployed reads evm.deployedBytecode. Their maps are not interchangeable.",
  ),
  pcs: z
    .array(z.int().nonnegative())
    .min(1)
    .describe(
      "Byte program counters in the selected bytecode object, not instruction indexes",
    ),
  sources: z
    .array(
      z.strictObject({
        name: z
          .string()
          .min(1)
          .describe("Source name exactly as it appears under sources"),
        path: absoluteLocalPathStringSchema.describe(
          "Absolute path to the local file for that source",
        ),
      }),
    )
    .refine(
      (sources) =>
        new Set(sources.map(({ name }) => name)).size === sources.length,
      "Each source name can be supplied once.",
    )
    .optional()
    .describe(
      "Local source files to compare with compiler metadata. Attribution is unverified unless the compiler output matches expected_sha256.",
    ),
  max_artifact_bytes: parameterBudgetSchema(
    BUDGETS.max_artifact_bytes,
  ).describe("Maximum compiler output bytes to read (default 64 MiB)"),
  max_source_bytes: parameterBudgetSchema(BUDGETS.max_source_bytes).describe(
    "Maximum bytes to read from each source file (default 4 MiB)",
  ),
  max_snippet_bytes: parameterBudgetSchema(BUDGETS.max_snippet_bytes).describe(
    "Maximum source bytes shown per PC (default 240). Longer spans are truncated.",
  ),
});
export type MapSoliditySourceInput = z.output<
  typeof mapSoliditySourceInputSchema
>;

const byteCount = z.int().nonnegative();
const fileShape = {
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: byteCount,
};

export const soliditySourceMapReportSchema = z.strictObject({
  artifact: z.strictObject(fileShape),
  selection: z.strictObject({
    source_unit: z.string(),
    contract: z.string(),
    code: codeKindSchema,
  }),
  ...soliditySourceMapDecodingSchema.shape,
  sources: z.array(soliditySourceBindingSchema.extend(fileShape)),
  limitations: z.array(z.string()),
});
export type SoliditySourceMapReport = z.output<
  typeof soliditySourceMapReportSchema
>;
