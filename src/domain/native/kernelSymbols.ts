import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { DEFAULT_STATIC_READ_BYTES } from "../artifactReadBudget.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const KERNEL_SYMBOLS_FILE_CEILING_BYTES = 1_073_741_824;
export const MAX_INSPECT_KERNEL_SYMBOLS_READ_BYTES = 1_073_741_824;
export const MAX_INSPECT_KERNEL_SYMBOLS_PAGE = 4096;

export const KERNEL_SYMBOL_TEXT_BUDGET = {
  minimum: 1,
  maximum: 268_435_456,
  default_value: 16_777_216,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const kernelSymbolTextLimit = (
  effectiveValue: number,
  requiredValue?: number | bigint,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    "max_text_bytes",
    KERNEL_SYMBOL_TEXT_BUDGET,
    effectiveValue,
    requiredValue,
  );

export const KERNEL_SYMBOLS_LIMITATIONS = {
  notFound:
    "No kallsyms token table was found in the bytes of this file. That is an observation about this file, not proof that the kernel has no symbols: compressed payloads are not decompressed, and a kernel whose digit tokens are not the digits themselves is not located.",
  addresses:
    "The address table (kallsyms_offsets with kallsyms_relative_base, or kallsyms_addresses) is not decoded, so symbols carry no addresses.",
  layout:
    "Only the layout written by scripts/kallsyms.c since Linux 5.10 is recognised: 32-bit markers, ULEB128 name lengths and 256 token entries.",
} as const;

export const inspectKernelSymbolsInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to an uncompressed kernel image (vmlinux or raw Image)",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_KERNEL_SYMBOLS_READ_BYTES)
    .default(DEFAULT_STATIC_READ_BYTES)
    .describe(
      "Maximum bytes this reader reads while searching for the tables and decoding the selected page (default 64 MiB). A larger file is refused with the bytes needed; its one hashing pass is not counted",
    ),
  max_text_bytes: parameterBudgetSchema(KERNEL_SYMBOL_TEXT_BUDGET).describe(
    "Maximum symbol name bytes decoded for one returned page (default 16 MiB)",
  ),
  offset: z
    .number()
    .int()
    .min(0)
    .max(0xffffffff)
    .default(0)
    .describe("Zero-based index of the first symbol to return"),
  limit: z
    .number()
    .int()
    .min(0)
    .max(MAX_INSPECT_KERNEL_SYMBOLS_PAGE)
    .default(64)
    .describe("Maximum symbols to return in this page; 0 returns counts only"),
});
export type InspectKernelSymbolsInput = z.infer<
  typeof inspectKernelSymbolsInputSchema
>;

const storedNameSchema = z.union([
  z.strictObject({ text: z.string() }),
  z.strictObject({
    text: z.null(),
    bytes_hex: z.string().regex(/^(?:[0-9a-f]{2})+$/u),
  }),
]);
export type KernelStoredName = z.infer<typeof storedNameSchema>;

const symbolSchema = z.strictObject({
  index: uint,
  type: z.string().length(1),
  name: storedNameSchema,
});
export type KernelSymbol = z.infer<typeof symbolSchema>;

const tablesSchema = z.strictObject({
  num_syms: z.strictObject({ offset: uint, value: uint }),
  names: z.strictObject({ offset: uint, bytes: uint }),
  markers: z.strictObject({ offset: uint, count: uint }),
  token_table: z.strictObject({ offset: uint, bytes: uint }),
  token_index: z.strictObject({ offset: uint }),
});

export const kernelSymbolsSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.literal("kallsyms"),
  status: z.enum(["located", "not_found"]),
  layout: z
    .strictObject({
      byte_order: z.enum(["little", "big"]),
      alignment_bytes: z.union([z.literal(4), z.literal(8)]),
      pointer_width: z.union([z.literal(32), z.literal(64)]),
      evidence: z.array(z.string().min(1)).min(1),
    })
    .nullable(),
  tables: tablesSchema.nullable(),
  coverage: z.strictObject({
    symbols: z.strictObject({
      status: knownCoverageStatusSchema,
      total: uint,
    }),
  }),
  page: z.strictObject({
    offset: uint,
    limit: uint,
    returned: uint,
    total: uint,
    next_offset: uint.nullable(),
  }),
  symbols: z.array(symbolSchema),
  limitations: z.array(z.string().min(1)),
});
export type KernelSymbols = z.infer<typeof kernelSymbolsSchema>;
