import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

export const DELPHI_MAP_OPERATION = "inspect_delphi_map";

export const DELPHI_MAP_FILE_BYTES = {
  minimum: 1,
  default_value: 4 * 1024 * 1024,
  maximum: 16 * 1024 * 1024,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const delphiMapFileLimit = (effective: number) =>
  parameterBudgetLimit("max_file_bytes", DELPHI_MAP_FILE_BYTES, effective);

const coordinate = z.string().regex(/^[0-9A-Fa-f]+:[0-9A-Fa-f]+$/u);
const address = coordinate.describe(
  "Recorded hexadecimal segment:offset coordinate",
);
const nonnegative = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const line = nonnegative.positive();
const collection = z.enum(["publics", "lines", "segments", "segment_summary"]);
const maximumPageRows = 128;

export const inspectDelphiMapInputSchema = z
  .strictObject({
    path: absoluteLocalPathStringSchema,
    collection: collection
      .default("publics")
      .describe(
        "Select public symbols, source lines, detailed segments, or the segment summary",
      ),
    address: coordinate
      .optional()
      .describe("Match an exact coordinate from the selected MAP table"),
    symbol: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Match a complete, case-sensitive name in the publics collection",
      ),
    offset: nonnegative
      .default(0)
      .describe("Zero-based offset among matching rows"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(maximumPageRows)
      .default(32)
      .describe("Maximum matching rows to return"),
    max_file_bytes: parameterBudgetSchema(DELPHI_MAP_FILE_BYTES).describe(
      "Maximum MAP file size in bytes",
    ),
  })
  .refine(
    (input) => input.collection === "publics" || input.symbol === undefined,
    {
      path: ["symbol"],
      message: "Symbol name filtering requires the publics collection.",
    },
  );

const publicLocations = z.strictObject({
  first_line: line,
  rows: line,
});
const publicRow = z.strictObject({
  kind: z.literal("public"),
  address,
  symbol: z.string(),
  by_name: publicLocations.nullable(),
  by_value: publicLocations.nullable(),
});
const sourceTable = z.strictObject({
  header_line: line,
  module: z.string(),
  source: z.string(),
  section: z.string(),
});
const sourceRow = z.strictObject({
  kind: z.literal("line"),
  address,
  header_line: line,
  source_line: z.string().regex(/^[0-9]+$/u),
  map_line: line,
});
const segmentColumns = {
  length_hex: z.string().regex(/^[0-9a-f]+$/iu),
  segment_class: z.string(),
  segment_name: z.string(),
};
const segmentSummaryRow = z.strictObject({
  kind: z.literal("segment_summary"),
  address: coordinate.describe(
    "Printed start coordinate with an unverified address space",
  ),
  ...segmentColumns,
  map_line: line,
});
const segmentRow = z.strictObject({
  kind: z.literal("segment"),
  address,
  ...segmentColumns,
  segment_group: z.string(),
  module: z.string(),
  attributes: z
    .discriminatedUnion("name", [
      z.strictObject({
        name: z.literal("ACBP"),
        value: z.string().regex(/^[0-9a-f]+$/iu),
      }),
      z.strictObject({ name: z.literal("ALIGN"), value: z.string().min(1) }),
    ])
    .nullable(),
  map_line: line,
});
const table = z.strictObject({
  first_header_line: line.nullable(),
  malformed_rows: nonnegative,
  first_malformed_line: line.nullable(),
});

const entryPointDeclaration = z.strictObject({ address, map_line: line });
const programEntryPoint = z.strictObject({
  first_declaration: entryPointDeclaration,
  declarations: line,
  conflicting_declaration: entryPointDeclaration
    .exactOptional()
    .describe("First later declaration with a different recorded coordinate"),
});

export const delphiMapSchema = z.strictObject({
  artifact: z.strictObject({
    path: localPathStringSchema,
    sha256: digestSchema,
    bytes: nonnegative,
  }),
  format: z.literal("rad-studio-style-map"),
  compiler: z.null(),
  executable_association: z.literal("unverified"),
  program_entry_point: programEntryPoint
    .nullable()
    .exactOptional()
    .describe(
      "Recorded entry declarations in the MAP, with no executable binding",
    ),
  collection,
  tables: z.strictObject({
    by_name: table,
    by_value: table,
    lines: table,
    segments: table.optional(),
    segment_summary: table.optional(),
  }),
  rows: z
    .array(
      z.discriminatedUnion("kind", [
        publicRow,
        sourceRow,
        segmentRow,
        segmentSummaryRow,
      ]),
    )
    .max(maximumPageRows),
  source_tables: z.array(sourceTable).max(maximumPageRows),
  page: z.strictObject({
    status: knownCoverageStatusSchema,
    table_present: z.boolean(),
    offset: nonnegative,
    limit: z.number().int().min(1).max(maximumPageRows),
    observed_matches: nonnegative,
    next_offset: nonnegative.nullable(),
  }),
  limitations: z.array(z.string()),
});

export type InspectDelphiMapInput = z.output<
  typeof inspectDelphiMapInputSchema
>;
export type DelphiMapReport = z.output<typeof delphiMapSchema>;
