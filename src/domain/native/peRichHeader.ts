import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { digestSchema } from "../digests.js";
import { fixedTupleSchema } from "../fixedTupleSchema.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const uint16 = z.number().int().min(0).max(0xffff);
const range = z.strictObject({ offset: uint, bytes: uint });

export const MAX_INSPECT_PE_RICH_HEADER_FILE_BYTES = 536870912;
export const PE_RICH_HEADER_ENTRY_BUDGET = {
  minimum: 1,
  maximum: 65536,
  default_value: 1024,
  unit: "count",
} as const satisfies ParameterBudget;

export const peRichHeaderEntryLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    "max_entries",
    PE_RICH_HEADER_ENTRY_BUDGET,
    effectiveValue,
  );

export const PE_RICH_HEADER_START_BYTES = 16;
export const PE_RICH_HEADER_ENTRY_BYTES = 8;
export const PE_RICH_HEADER_FOOTER_BYTES = 8;

export const inspectPeRichHeaderInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a PE image",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_PE_RICH_HEADER_FILE_BYTES)
    .default(67108864)
    .describe(
      "Maximum bytes this reader reads from the artifact: headers, DOS stub and Rich header (default 64 MiB). The file may be larger; its one hashing pass is not counted",
    ),
  max_entries: parameterBudgetSchema(PE_RICH_HEADER_ENTRY_BUDGET).describe(
    "Maximum Rich header entries to decode; exceeding the budget fails without partial success",
  ),
});
export type InspectPeRichHeaderInput = z.infer<
  typeof inspectPeRichHeaderInputSchema
>;

const entrySchema = z.strictObject({
  product_id: uint16,
  build: uint16,
  count: uint,
});
export type PeRichHeaderEntry = z.infer<typeof entrySchema>;

export const PE_RICH_HEADER_MALFORMED_REASONS = [
  "start_marker_missing",
  "partial_entry",
] as const;

const richHeaderSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("absent") }),
  z.strictObject({
    state: z.literal("malformed"),
    reason: z.enum(PE_RICH_HEADER_MALFORMED_REASONS),
    footer_location: range,
    key: uint,
  }),
  z.strictObject({
    state: z.literal("present"),
    location: range,
    footer_location: range,
    key: uint,
    checksum: z.strictObject({ computed: uint, matches: z.boolean() }),
    padding: fixedTupleSchema([uint, uint, uint]),
    entries: z.array(entrySchema),
  }),
]);
export type PeRichHeaderRecord = z.infer<typeof richHeaderSchema>;

export const PE_RICH_HEADER_LIMITATIONS = [
  "The Rich header is an undocumented linker record. Product IDs and build numbers are reported as stored; this inspection does not name the tools or Visual Studio releases they stand for.",
  "Only a Rich footer followed by nothing but zero bytes up to the PE signature is read, as the linker writes it. An earlier footer, such as one inside an image embedded in a custom DOS stub, is not reported.",
  "The checksum covers the DOS header except e_lfanew, the bytes before the DanS marker and the decoded entries. A match does not show that the rest of the image is unchanged, and a mismatch does not show which covered bytes changed.",
] as const;

export const PE_RICH_HEADER_ABSENT_LIMITATION =
  "No Rich footer ends directly before the PE signature, with only zero bytes between them. That is observed absence of the record; linkers other than Microsoft's omit it, and it can be removed after linking." as const;

export const peRichHeaderSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: uint,
  }),
  format: z.enum(["pe32", "pe32-plus"]),
  machine: uint,
  pe_header_offset: uint,
  rich_header: richHeaderSchema,
  limitations: z.array(z.string().min(1)),
});
export type PeRichHeader = z.infer<typeof peRichHeaderSchema>;
