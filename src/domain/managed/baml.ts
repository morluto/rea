import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { coverageStatusSchema } from "../coverage.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

export const BAML_FORMAT = "baml";

export const BAML_HEADER_BYTES = 28;

const BAML_SIGNATURE = Buffer.concat([
  Buffer.of(12, 0, 0, 0),
  Buffer.from("MSBAML", "utf16le"),
]);

const BAML_FEATURE_LENGTH_BYTES = 4;

export const hasBamlHeader = (prefix: Uint8Array, fileSize: number): boolean =>
  fileSize < BAML_SIGNATURE.length
    ? prefix.length === fileSize &&
      fileSize > BAML_FEATURE_LENGTH_BYTES &&
      BAML_SIGNATURE.subarray(0, fileSize).equals(prefix)
    : prefix.length >= BAML_SIGNATURE.length &&
      BAML_SIGNATURE.equals(prefix.subarray(0, BAML_SIGNATURE.length));

export const BAML_READ_BUDGETS = {
  max_file_bytes: {
    minimum: BAML_HEADER_BYTES,
    maximum: 64 * 1024 * 1024,
    default_value: 16 * 1024 * 1024,
  },
  max_records: { minimum: 1, maximum: 4_194_304, default_value: 262_144 },
  max_elements: { minimum: 1, maximum: 262_144, default_value: 16_384 },
  max_text_bytes: {
    minimum: 1,
    maximum: 256 * 1024 * 1024,
    default_value: 64 * 1024 * 1024,
  },
} as const;
export type BamlReadBudget = keyof typeof BAML_READ_BUDGETS;

const bamlBudget = (parameter: BamlReadBudget): ParameterBudget => ({
  ...BAML_READ_BUDGETS[parameter],
  unit:
    parameter === "max_file_bytes" || parameter === "max_text_bytes"
      ? "bytes"
      : "count",
});

export const bamlBudgetLimit = (
  parameter: BamlReadBudget,
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(parameter, bamlBudget(parameter), effectiveValue);

const budget = (name: BamlReadBudget) =>
  parameterBudgetSchema(bamlBudget(name));

export const bamlLimitsSchema = z.strictObject({
  max_file_bytes: budget("max_file_bytes").describe(
    "Maximum selected file size in bytes; exceeding the budget fails without partial success",
  ),
  max_records: budget("max_records").describe(
    "Maximum BAML records to read; exceeding the budget fails without partial success",
  ),
  max_elements: budget("max_elements").describe(
    "Maximum elements to report; exceeding the budget fails without partial success",
  ),
  max_text_bytes: budget("max_text_bytes").describe(
    "Maximum UTF-8 bytes of names and values to report, counting a declared name again for every record that uses it; exceeding the budget fails without partial success",
  ),
});
export type BamlLimits = z.infer<typeof bamlLimitsSchema>;

export const inspectBamlInputSchema = bamlLimitsSchema.extend({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to the selected .baml file, such as a member extracted from <Assembly>.g.resources",
  ),
});
export type InspectBamlInput = z.infer<typeof inspectBamlInputSchema>;

const id = z.int().min(-32768).max(32767);
const count = z.int().nonnegative();

export const BAML_VALUE_KINDS = [
  "literal",
  "converted",
  "custom",
  "extension",
  "static-resource",
  "type",
  "string",
  "event",
  "directive",
] as const;

const bamlPropertySchema = z.strictObject({
  property: z.string(),
  value_kind: z.enum(BAML_VALUE_KINDS),
  value: z.string().nullable(),
  converter: z.string().nullable(),
});

const bamlElementSchema = z.strictObject({
  index: count,
  parent: count.nullable(),
  depth: count,
  type: z.string(),
  property: z.string().nullable(),
  role: z.enum(["element", "key", "static-resource"]),
  name: z.string().nullable(),
  key: z.string().nullable(),
  uid: z.string().nullable(),
  connection_id: z.int().nullable(),
  properties: z.array(bamlPropertySchema),
  content: z.array(z.string()),
});

const bamlBindingSchema = z.strictObject({
  element: count,
  property: z.string().nullable(),
  kind: z.enum(["Binding", "TemplateBinding"]),
  path: z.string().nullable(),
  element_name: z.string().exactOptional(),
  mode: z.string().exactOptional(),
  converter: z.string().exactOptional(),
  relative_source: z.string().exactOptional(),
});

const bamlEventHandlerSchema = z.strictObject({
  element: count,
  element_type: z.string(),
  element_name: z.string().nullable(),
  connection_id: z.int().nullable(),
  event: z.string(),
  handler: z.string(),
  class_name: z.string().nullable(),
});

export const bamlDocumentSchema = z.strictObject({
  artifact: artifactReportSourceSchema(count),
  format: z.strictObject({
    feature: z.literal("MSBAML"),
    reader_version: z.string(),
    updater_version: z.string(),
    writer_version: z.string(),
  }),
  known_types_source: z.string(),
  class_name: z.string().nullable(),
  assemblies: z.array(z.strictObject({ id, name: z.string() })),
  types: z.array(
    z.strictObject({ id, name: z.string(), assembly: z.string().nullable() }),
  ),
  xml_namespaces: z.array(
    z.strictObject({
      prefix: z.string(),
      namespace: z.string(),
      assemblies: z.array(z.string()),
    }),
  ),
  clr_mappings: z.array(
    z.strictObject({
      xml_namespace: z.string(),
      clr_namespace: z.string(),
      assembly: z.string().nullable(),
    }),
  ),
  elements: z.array(bamlElementSchema),
  bindings: z.array(bamlBindingSchema),
  event_handlers: z.array(bamlEventHandlerSchema).exactOptional(),
  resource_references: z.array(
    z.strictObject({
      element: count,
      property: z.string(),
      kind: z.enum(["StaticResource", "DynamicResource"]),
      key: z.string(),
    }),
  ),
  record_counts: z.record(z.string(), count),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    records: count,
    elements: count,
  }),
  limitations: z.array(z.string().min(1)),
});
export type BamlDocument = z.infer<typeof bamlDocumentSchema>;
export type BamlElement = z.infer<typeof bamlElementSchema>;
export type BamlProperty = z.infer<typeof bamlPropertySchema>;
