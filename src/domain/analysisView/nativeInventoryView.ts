import { asRecord } from "../../kernel/isRecord.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { nativeViewParentContext } from "./nativeViewContext.js";
import { z } from "zod";
import { analysisStringSchema } from "../native/nativeString.js";
import { inventoryDiscoveryCoverageSchema } from "../native/inventoryCoverage.js";
import { addressedValueSchema } from "../native/nativeInventory.js";
import {
  isNativeInventoryOperation,
  type NativeInventoryOperation,
} from "../native/nativeOperations.js";
import {
  listNamesFact,
  listProceduresFact,
  listStringsFact,
  searchProceduresFact,
  searchStringsFact,
} from "../native/nativeOperationFacts.js";
import { err, ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  assertOwnedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  INSPECT_ANALYSIS_VIEW_OPERATION,
  analysisViewInputError,
  analysisViewPageTooLarge,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { pickFields } from "./selectViewRows.js";
import {
  PLACEHOLDER_COVERAGE,
  selectViewPageWithSingleRowFallback,
} from "./byteBoundedViewRows.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { fallbackEnvelopeTooLarge } from "./analysisViewPageBudget.js";

const inventoryRecordSchema = addressedValueSchema.extend({
  provider_value: analysisStringSchema.shape.provider_value,
  decoding: analysisStringSchema.shape.decoding,
  string: z.union([
    analysisStringSchema.shape.string,
    addressedValueSchema.shape.string,
  ]),
});
type InventoryRecord = z.infer<typeof inventoryRecordSchema>;
const fieldSchema = inventoryRecordSchema.keyof();

export const nativeInventoryViewRequestSchema = z.strictObject({
  kind: z.literal("native-inventory"),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().default(64),
  fields: z
    .array(fieldSchema)
    .exactOptional()
    .describe(
      "Select record fields; address and source_index preserve identity. Selecting value also retains its string and decoding qualifications. Omit for every recorded field. Search tools filter before retention.",
    ),
});

export const nativeInventoryAliasViewRequestSchema = z.strictObject({
  kind: z.literal("native-inventory-aliases"),
  source_index: z.int().nonnegative().describe("Original procedure row index."),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(32),
});

const aliasPageForRow = (
  record: unknown,
  sourceIndex: number,
): z.input<typeof nativeInventoryAliasViewRequestSchema> | undefined => {
  const names = asRecord(record)?.matched_aliases;
  return Array.isArray(names) && names.length > 1
    ? { kind: "native-inventory-aliases", source_index: sourceIndex }
    : undefined;
};

export const smallerProcedureSelection = (
  operation: string,
  delivered: unknown,
): z.input<typeof nativeInventoryAliasViewRequestSchema> | undefined => {
  if (operation === searchProceduresFact.operation)
    return Array.isArray(delivered) && delivered.length === 1
      ? aliasPageForRow(delivered[0], 0)
      : undefined;
  if (operation !== INSPECT_ANALYSIS_VIEW_OPERATION) return undefined;
  const page = asRecord(delivered);
  if (
    page?.kind !== "native-inventory" ||
    page.parent_operation !== searchProceduresFact.operation ||
    !Array.isArray(page.rows) ||
    page.rows.length !== 1
  )
    return undefined;
  const row = asRecord(page.rows[0]);
  return typeof row?.source_index === "number"
    ? aliasPageForRow(row.record, row.source_index)
    : undefined;
};

export const nativeInventoryAliasItemsSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("recorded"),
    aliases: z.array(
      z.strictObject({ alias_index: z.int().nonnegative(), name: z.string() }),
    ),
  }),
  z.strictObject({ state: z.literal("not-recorded"), aliases: z.null() }),
]);

export const nativeInventoryViewRowSchema = z.strictObject({
  source_index: z.number().int().nonnegative(),
  record: inventoryRecordSchema.partial().required({ address: true }),
});

export const nativeInventorySummarySchema = z.strictObject({
  collection: z.enum(["procedures", "strings", "names"]),
  row_count: z.number().int().nonnegative(),
  discovery_coverage: inventoryDiscoveryCoverageSchema,
  selectable_fields: z.array(fieldSchema),
});

const readInventory = {
  list_names: createAnalysisViewResultReader(listNamesFact.schema),
  list_procedures: createAnalysisViewResultReader(listProceduresFact.schema),
  search_procedures: createAnalysisViewResultReader(
    searchProceduresFact.schema,
  ),
  list_strings: createAnalysisViewResultReader(listStringsFact.schema),
  search_strings: createAnalysisViewResultReader(searchStringsFact.schema),
} satisfies Record<NativeInventoryOperation, unknown>;

const inventoryContext = (
  parent: AnalysisViewParent,
  operation: NativeInventoryOperation,
) => ({
  ...nativeViewParentContext(parent, operation),
  limitations: boundedViewLimitations(parent),
  unknowns: [
    "Counts and paging describe the retained provider-reported rows, not complete discovery of every program object. Missing matches do not establish absence outside that observation.",
    ...(parent.artifact == null
      ? ["No artifact identity was bound to the source Evidence."]
      : []),
  ],
});

const projectAliasPage = (
  shared: ReturnType<typeof inventoryContext>,
  rows: readonly InventoryRecord[],
  view: z.output<typeof nativeInventoryAliasViewRequestSchema>,
) => {
  const row = rows[view.source_index];
  if (row === undefined)
    return err(
      analysisViewInputError([
        {
          path: ["view", "source_index"],
          reason: "out_of_range",
          message: `Select an original row index from the ${rows.length} retained procedure rows.`,
        },
      ]),
    );
  const { matched_aliases: names } = row;
  const context = {
    ...shared,
    kind: view.kind,
    parent_operation: "search_procedures" as const,
    view,
    procedure: {
      address: row.address,
      value: row.value,
      source_index: view.source_index,
    },
  };
  const { items: aliases, coverage } = selectViewPageWithSingleRowFallback(
    names ?? [],
    view,
    {
      matches: undefined,
      project: (name, alias_index) => ({ alias_index, name }),
    },
    context,
    "procedure alias",
    {
      envelope: {
        ...context,
        items: { state: "recorded", aliases: [] },
        coverage: PLACEHOLDER_COVERAGE,
      },
    },
  );
  const items: z.output<typeof nativeInventoryAliasItemsSchema> =
    names === undefined
      ? { state: "not-recorded", aliases: null }
      : { state: "recorded", aliases };
  const page = { ...context, items };
  const reported = names === undefined ? null : coverage;
  if (fallbackEnvelopeTooLarge(aliases.length, page, reported))
    return analysisViewPageTooLarge(
      shared.parent_evidence_id,
      "The procedure alias page cannot fit the analysis-view byte allowance.",
    );
  return ok({ ...page, coverage: reported });
};

export const projectNativeInventoryView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  if (
    !isNativeInventoryOperation(parent.operation) ||
    (view.kind !== "summary" &&
      view.kind !== "native-inventory" &&
      view.kind !== "native-inventory-aliases")
  )
    return invalidAnalysisView(
      "Use summary or native-inventory for inventory Evidence, or native-inventory-aliases for search_procedures Evidence.",
    );
  assertOwnedView<
    | SummaryAnalysisView
    | z.output<typeof nativeInventoryViewRequestSchema>
    | z.output<typeof nativeInventoryAliasViewRequestSchema>
  >(view, "summary", "native-inventory", "native-inventory-aliases");
  if (
    view.kind === "native-inventory-aliases" &&
    parent.operation !== "search_procedures"
  )
    return invalidAnalysisView(
      "Alias pages require search_procedures Evidence.",
      "kind",
    );
  const strings =
    parent.operation === "list_strings" ||
    parent.operation === "search_strings";
  const parsed = readInventory[parent.operation](parent);
  if (!parsed.ok) return parsed;
  const rows: readonly InventoryRecord[] = parsed.value;
  const shared = inventoryContext(parent, parent.operation);
  if (view.kind === "summary")
    return completeSummaryView(
      shared,
      view,
      {
        collection: strings
          ? ("strings" as const)
          : parent.operation === "list_names"
            ? ("names" as const)
            : ("procedures" as const),
        row_count: rows.length,
        discovery_coverage: "unknown" as const,
        selectable_fields: fieldSchema.options,
      },
      rows.length,
    );
  if (view.kind === "native-inventory-aliases")
    return projectAliasPage(shared, rows, view);
  // Normalize the selection once: repeated caller fields must not multiply
  // work or temporary entries for every retained row. Keep the original view.
  const fields =
    view.fields === undefined
      ? undefined
      : [...new Set(view.fields)].filter((field) => field !== "address");
  const selectingValue = fields?.includes("value") === true;
  const context = { ...shared, kind: "native-inventory" as const, view };
  const { items: selectedRows, coverage } = selectViewPageWithSingleRowFallback(
    rows,
    view,
    {
      matches: undefined,
      project: (record, source_index) => ({
        source_index,
        record:
          fields === undefined
            ? record
            : {
                address: record.address,
                ...(selectingValue && record.string !== undefined
                  ? { string: record.string }
                  : {}),
                ...(selectingValue && record.decoding !== undefined
                  ? { decoding: record.decoding }
                  : {}),
                ...pickFields(record, fields),
              },
      }),
    },
    context,
    "native inventory",
  );
  return ok({ ...context, rows: selectedRows, coverage });
};
