import { completeSummaryView } from "./analysisViewBase.js";
import { nativeViewParentContext } from "./nativeViewContext.js";
import { z } from "zod";
import { analysisStringSchema } from "../native/nativeString.js";
import { inventoryDiscoveryCoverageSchema } from "../native/inventoryCoverage.js";
import type { JsonValue } from "../jsonValue.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import { Budget } from "../budget.js";
import {
  addressedValueSchema,
  isNativeInventoryOperation,
  type NativeInventoryOperation,
} from "../native/nativeInventory.js";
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
  ANALYSIS_VIEW_PAGE_BYTES,
  analysisViewInputError,
  analysisViewPageTooLarge,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { viewPageBytesWithDigest } from "./analysisViewPageBudget.js";
import { pickFields } from "./selectViewRows.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  boundedViewLimitations,
  pageViewCoverage,
} from "./analysisViewCoverage.js";

/** Preserve all canonical native row metadata, including string decoding facts. */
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

export const nativeInventoryAliasItemsSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("recorded"),
    aliases: z.array(
      z.strictObject({ alias_index: z.int().nonnegative(), name: z.string() }),
    ),
  }),
  z.strictObject({ state: z.literal("not-recorded"), aliases: z.null() }),
]);

/** Parent Evidence ID plus source_index identifies even same-address alternatives. */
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

/** Retained inventory Evidence reads through its parent operation's contract. */
const readInventory = {
  list_names: createAnalysisViewResultReader(listNamesFact.schema),
  list_procedures: createAnalysisViewResultReader(listProceduresFact.schema),
  search_procedures: createAnalysisViewResultReader(
    searchProceduresFact.schema,
  ),
  list_strings: createAnalysisViewResultReader(listStringsFact.schema),
  search_strings: createAnalysisViewResultReader(searchStringsFact.schema),
} satisfies Record<NativeInventoryOperation, unknown>;

/** Project already completed provider observations without another provider read or sort. */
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
  const shared = {
    ...nativeViewParentContext(parent, parent.operation),
    limitations: boundedViewLimitations(parent),
    unknowns: [
      "Counts and paging describe the retained provider-reported rows, not complete discovery of every program object. Missing matches do not establish absence outside that observation.",
      ...(parent.artifact == null
        ? ["No artifact identity was bound to the source Evidence."]
        : []),
    ],
  };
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
  if (view.kind === "native-inventory-aliases") {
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
    const items: z.output<typeof nativeInventoryAliasItemsSchema> =
      names === undefined
        ? { state: "not-recorded", aliases: null }
        : { state: "recorded", aliases: [] };
    const count = Math.max(
      0,
      Math.min(view.limit, (names?.length ?? 0) - view.offset),
    );
    const result = {
      ...shared,
      kind: view.kind,
      parent_operation: "search_procedures" as const,
      view,
      procedure: {
        address: row.address,
        value: row.value,
        source_index: view.source_index,
      },
      items,
      coverage:
        names === undefined
          ? null
          : pageViewCoverage(view.offset, count, names.length),
    };
    const budget = new Budget(ANALYSIS_VIEW_PAGE_BYTES);
    const tooLarge = () =>
      analysisViewPageTooLarge(
        parent.evidenceId,
        "The procedure alias page cannot fit the analysis-view byte allowance.",
      );
    // Charge the result header, including the future digest and empty alias
    // array, before adding any alias entries.
    const headerBytes = viewPageBytesWithDigest(result);
    if (!budget.tryCharge(headerBytes)) return tooLarge();
    if (names !== undefined && items.state === "recorded") {
      for (let index = 0; index < count; index++) {
        const aliasIndex = view.offset + index;
        const alias = { alias_index: aliasIndex, name: names[aliasIndex]! };
        const entryBytes =
          jsonValueByteLength(alias, budget.remaining) + (index === 0 ? 0 : 1);
        if (!budget.tryCharge(entryBytes)) return tooLarge();
        items.aliases.push(alias);
      }
    }
    return ok(result);
  }
  // Normalize the selection once: repeated caller fields must not multiply
  // work or temporary entries for every retained row. Keep the original view.
  const fields =
    view.fields === undefined
      ? undefined
      : [...new Set(view.fields)].filter((field) => field !== "address");
  const selectingValue = fields?.includes("value") === true;
  const context = { ...shared, kind: "native-inventory" as const, view };
  const selected = selectByteBoundedViewRows(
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
    {
      parentEvidenceId: shared.parent_evidence_id,
      facet: "native inventory",
      envelope: {
        ...context,
        rows: [],
        coverage: PLACEHOLDER_COVERAGE,
      } as JsonValue,
    },
  );
  if (!selected.ok) return selected;
  return ok({
    ...context,
    rows: selected.value.rows,
    coverage: pageViewCoverage(
      view.offset,
      selected.value.rows.length,
      selected.value.total,
    ),
  });
};
