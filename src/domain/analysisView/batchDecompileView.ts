import { completeSummaryView } from "./analysisViewBase.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import {
  committedProviderSchema,
  type CommittedProviderIdentity,
} from "../analysisProfile.js";
import { digestSchema } from "../digests.js";
import { pseudocodeAbsenceSchema } from "../native/pseudocodeAbsence.js";
import { providerSchema } from "../evidence.js";
import {
  batchDecompileResultSchema,
  batchItemLimitationsSchema,
  batchProcedureIdentitySchema,
  type BatchDecompileItem,
  type BatchDecompileResult,
} from "../native/batchDecompile.js";
import { analysisErrorProjectionSchema } from "../analysisErrorProjectionSchema.js";
import { ok } from "../result.js";
import {
  selectViewLimitations,
  boundedViewMessages,
} from "./analysisViewCoverage.js";
import {
  ANALYSIS_VIEW_PAGE_BYTES,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import {
  createReportProjector,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import {
  viewPageBytesWithDigest,
  WIDEST_VIEW_PAGE_COVERAGE,
} from "./analysisViewPageBudget.js";
import {
  analysisTextPageItemSchema,
  byteBoundedAnalysisTextPage,
} from "./analysisViewText.js";
import { filterSet } from "./selectViewRows.js";

const OPERATION = "batch_decompile" as const;

const offset = z.int().nonnegative().default(0);

const itemsRequestSchema = z.strictObject({
  kind: z.literal("batch-decompile"),
  collection: z.literal("items"),
  offset,
  limit: z.int().positive().default(64),
  where: z
    .strictObject({
      indices: z
        .array(z.int().nonnegative())
        .optional()
        .describe(
          "Exact zero-based positions in the original batch, which keep duplicate selectors distinct. Omitted selects all; [] selects none.",
        ),
      addresses: z
        .array(z.string())
        .optional()
        .describe(
          "Exact caller-selected symbols or addresses as submitted. Omitted selects all; [] selects none.",
        ),
      procedure_addresses: z
        .array(z.string())
        .optional()
        .describe(
          "Exact observed canonical entries. An item with unknown procedure identity never matches. Omitted selects all; [] selects none.",
        ),
      statuses: z
        .array(z.enum(["ok", "unavailable", "error"]))
        .optional()
        .describe("Item outcomes. Omitted selects all; [] selects none."),
    })
    .default({}),
  include_pseudocode: z
    .boolean()
    .default(false)
    .describe(
      "Opt into each selected successful item's complete pseudocode. Otherwise rows report pseudocode_code_units only.",
    ),
});

const pseudocodeRequestSchema = z.strictObject({
  kind: z.literal("batch-decompile"),
  collection: z.literal("pseudocode"),
  index: z.int().nonnegative().describe("Exact item position from a row."),
  offset: offset.describe("UTF-16 code-unit offset into this item's text."),
  limit: z
    .int()
    .positive()
    .default(16_384)
    .describe(
      "UTF-16 code units in this page. A page size only: coverage reports the complete body and the next offset.",
    ),
});

export const batchDecompileViewRequestSchema = z.discriminatedUnion(
  "collection",
  [itemsRequestSchema, pseudocodeRequestSchema],
);

type BatchDecompileViewRequest = z.output<
  typeof batchDecompileViewRequestSchema
>;

const itemIdentity = {
  index: z.int().nonnegative().describe("Position in the original batch."),
  address: z.string().describe("Original caller-selected symbol or address."),
  procedure: batchProcedureIdentitySchema,
};

const batchDecompileRowSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...itemIdentity,
    status: z.literal("ok"),
    pseudocode_code_units: z.int().positive(),
    pseudocode: z.string().min(1).exactOptional(),
    limitations: batchItemLimitationsSchema,
  }),
  z.strictObject({
    ...itemIdentity,
    status: z.literal("unavailable"),
    reason: z.literal("no_pseudocode"),
    pseudocode_absence: pseudocodeAbsenceSchema.exactOptional(),
    limitations: batchItemLimitationsSchema,
  }),
  z.strictObject({
    ...itemIdentity,
    status: z.literal("error"),
    error: analysisErrorProjectionSchema,
    limitations: batchItemLimitationsSchema,
  }),
]);

export const batchDecompileViewContextSchema = z.strictObject({
  batch: z.strictObject({
    total: z.int().nonnegative(),
    succeeded: z.int().nonnegative(),
    failed: z.int().nonnegative(),
    remaining: z.int().nonnegative().nullable(),
  }),
  source_provider: providerSchema.nullable(),
  source_analysis_profile_digest: digestSchema.nullable(),
  decompiling_provider: committedProviderSchema
    .nullable()
    .describe(
      "Provider committed by the batch's upstream analysis profile, or null when the parent records none.",
    ),
});

export const batchDecompileSummarySchema =
  batchDecompileViewContextSchema.extend({
    procedures: z.strictObject({
      distinct_resolved: z.int().nonnegative(),
      unknown_identity: z.int().nonnegative(),
      label_unavailable: z
        .int()
        .nonnegative()
        .describe(
          "Resolved items whose entry label is null, whether the provider had none or its lookup failed.",
        ),
    }),
    pseudocode: z.strictObject({
      code_units: z.int().nonnegative(),
      largest: z
        .strictObject({
          index: z.int().nonnegative(),
          code_units: z.int().positive(),
        })
        .nullable(),
    }),
    limitation_count: z.int().nonnegative(),
  });

export const batchDecompileViewCollections = {
  items: {
    request: itemsRequestSchema,
    rows: z.array(batchDecompileRowSchema),
  },
  pseudocode: {
    request: pseudocodeRequestSchema,
    item: z.strictObject({
      ...itemIdentity,
      ...analysisTextPageItemSchema.shape,
      pseudocode_code_units: z.int().positive(),
    }),
  },
} as const;

const upstreamProfileSchema = z.object({
  upstream_analysis_profile: z.object({ provider: committedProviderSchema }),
});

const decompilingProvider = (
  parent: AnalysisViewParent,
): CommittedProviderIdentity | null => {
  const parsed = upstreamProfileSchema.safeParse(
    parent.analysisProfile?.parameters,
  );
  return parsed.success ? parsed.data.upstream_analysis_profile.provider : null;
};

const batchContext = (
  parent: AnalysisViewParent,
  { total, succeeded, failed, remaining }: BatchDecompileResult,
) => ({
  batch: { total, succeeded, failed, remaining },
  source_provider: parent.provider ?? null,
  source_analysis_profile_digest: parent.analysisProfile?.digest ?? null,
  decompiling_provider: decompilingProvider(parent),
});

const summarizeBatch = (items: readonly BatchDecompileItem[]) => {
  const resolved = new Set<string>();
  let unknownIdentity = 0;
  let labelUnavailable = 0;
  let codeUnits = 0;
  let largest: { index: number; code_units: number } | null = null;
  for (const [index, item] of items.entries()) {
    if (item.procedure.status === "unknown") unknownIdentity++;
    else {
      resolved.add(item.procedure.address);
      if (item.procedure.name === null) labelUnavailable++;
    }
    if (item.status !== "ok") continue;
    codeUnits += item.pseudocode.length;
    if (largest === null || item.pseudocode.length > largest.code_units)
      largest = { index, code_units: item.pseudocode.length };
  }
  return {
    procedures: {
      distinct_resolved: resolved.size,
      unknown_identity: unknownIdentity,
      label_unavailable: labelUnavailable,
    },
    pseudocode: { code_units: codeUnits, largest },
  };
};

const itemRow = (
  item: BatchDecompileItem,
  index: number,
  includePseudocode: boolean,
): z.output<typeof batchDecompileRowSchema> => {
  const { address, procedure, limitations } = item;
  const result =
    item.status === "ok"
      ? {
          status: "ok" as const,
          pseudocode_code_units: item.pseudocode.length,
          ...(includePseudocode ? { pseudocode: item.pseudocode } : {}),
        }
      : item.status === "unavailable"
        ? {
            status: "unavailable" as const,
            reason: item.reason,
            ...(item.pseudocode_absence === undefined
              ? {}
              : { pseudocode_absence: item.pseudocode_absence }),
          }
        : { status: "error" as const, error: item.error };
  return {
    index,
    address,
    procedure,
    ...result,
    ...(limitations === undefined ? {} : { limitations }),
  };
};

const pseudocodeRefusal = (message: string) =>
  invalidAnalysisView(message, "index");

export const projectBatchDecompileView = createReportProjector(
  batchDecompileResultSchema,
  ["summary", "batch-decompile"],
  "batch_decompile Evidence supports summary and batch-decompile views of items or pseudocode.",
  (parent, view: SummaryAnalysisView | BatchDecompileViewRequest, batch) => {
    const limitations = selectViewLimitations(parent);
    const sharedFor = (unknownIdentity: number, pageOmission?: string) => ({
      ...viewParentIdentity(parent, OPERATION),
      artifact: parent.artifact ?? null,
      limitations: limitations.messages,
      unknowns: boundedViewMessages([], parent.evidenceId, "unknowns", [
        ...(pageOmission === undefined ? [] : [pageOmission]),
        ...(unknownIdentity === 0
          ? []
          : [
              `${String(unknownIdentity)} items have unknown procedure identity; their address is the caller's selector, not an observed entry.`,
            ]),
        ...(batch.remaining === null
          ? [
              "Older batch Evidence does not record how many requested addresses remained; total is the stored count.",
            ]
          : batch.remaining === 0
            ? []
            : [
                `${String(batch.remaining)} of ${String(batch.total)} requested addresses have no retained item result because the batch stopped; this Evidence covers only the ${String(batch.items.length)} retained items.`,
              ]),
        "Evidence limitations aggregate every item's provider observations; each item row also carries its own observation's limitations. A batch covers only its selected procedures, and exhausting a page establishes nothing outside it.",
      ]),
    });
    const context = batchContext(parent, batch);
    const summaryFor = (pageOmission?: string) => {
      const summary = summarizeBatch(batch.items);
      const shared = sharedFor(
        summary.procedures.unknown_identity,
        pageOmission,
      );
      const response = completeSummaryView(
        shared,
        { kind: "summary" },
        {
          ...context,
          ...summary,
          limitation_count: limitations.count,
        },
      );
      if (
        !response.ok ||
        pageOmission === undefined ||
        viewPageBytesWithDigest(response.value) <= ANALYSIS_VIEW_PAGE_BYTES
      )
        return response;
      const requiredNotes = [
        pageOmission,
        "Provider details are omitted from this summary. The parent Evidence preserves these values.",
      ];
      const fallback = {
        ...response.value,
        summary: {
          ...response.value.summary,
          source_provider: null,
          decompiling_provider: null,
        },
        unknowns: boundedViewMessages(
          response.value.unknowns,
          parent.evidenceId,
          "unknowns",
          requiredNotes,
        ),
      };
      if (
        fallback.artifact === null ||
        viewPageBytesWithDigest(fallback) <= ANALYSIS_VIEW_PAGE_BYTES
      )
        return ok(fallback);
      return ok({
        ...fallback,
        artifact: { path: "", sha256: fallback.artifact.sha256 },
        unknowns: boundedViewMessages(
          fallback.unknowns,
          parent.evidenceId,
          "unknowns",
          [
            ...requiredNotes,
            "The artifact path is omitted from this summary and remains in the parent Evidence.",
          ],
        ),
      });
    };
    if (view.kind === "summary") return summaryFor();
    let unknownIdentity = 0;
    for (const { procedure } of batch.items)
      if (procedure.status === "unknown") unknownIdentity++;
    const shared = sharedFor(unknownIdentity);
    if (view.collection === "items") {
      const indices = filterSet(view.where.indices);
      const addresses = filterSet(view.where.addresses);
      const entries = filterSet(view.where.procedure_addresses);
      const statuses = filterSet<string>(view.where.statuses);
      const matches = (item: (typeof batch.items)[number]) =>
        (addresses === undefined || addresses.has(item.address)) &&
        (statuses === undefined || statuses.has(item.status)) &&
        (entries === undefined ||
          (item.procedure.status === "resolved" &&
            entries.has(item.procedure.address)));
      const projectItem = (item: (typeof batch.items)[number], index: number) =>
        itemRow(item, index, view.include_pseudocode);
      const envelope = {
        kind: "batch-decompile" as const,
        view,
        ...shared,
        ...context,
      };
      return ok({
        ...envelope,
        ...selectViewPageWithSingleRowFallback(
          batch.items,
          view,
          { matches, project: projectItem, candidateIndices: indices },
          envelope,
          "batch decompile item",
        ),
      });
    }
    const item = batch.items[view.index];
    if (item === undefined)
      return pseudocodeRefusal(
        `Item ${String(view.index)} is outside this batch of ${String(batch.items.length)}.`,
      );
    if (item.status !== "ok")
      return pseudocodeRefusal(
        `Item ${String(view.index)} has status ${item.status} and no pseudocode; read its reason or error and limitations through the items collection.`,
      );
    const base = {
      kind: "batch-decompile" as const,
      view,
      ...shared,
      ...context,
    };
    const identity = {
      index: view.index,
      address: item.address,
      procedure: item.procedure,
      pseudocode_code_units: item.pseudocode.length,
    };
    const page = byteBoundedAnalysisTextPage(
      item.pseudocode,
      view,
      {
        ...base,
        item: {
          ...identity,
          text: "",
          unit: "utf16-code-units" as const,
        },
        coverage: WIDEST_VIEW_PAGE_COVERAGE,
      },
      "Pseudocode",
    );
    if (!page.ok) return page;
    const result = {
      ...base,
      item: { ...identity, ...page.value.item },
      coverage: page.value.coverage,
    };
    if (
      result.item.text.length <= 2 &&
      viewPageBytesWithDigest(result) > ANALYSIS_VIEW_PAGE_BYTES
    )
      return summaryFor(
        `This batch summary replaces the pseudocode page for item ${String(view.index)} because its metadata fills the analysis-view byte allowance. Read or export the parent Evidence to recover the complete pseudocode and procedure identity. To page Evidence JSON, use the same source with view kind evidence-json.`,
      );
    return ok(result);
  },
);
const deliveredPageSchema = z.looseObject({
  view: batchDecompileViewRequestSchema,
  items: z
    .array(z.looseObject({ index: z.int(), status: z.string() }))
    .optional(),
});

export const smallerBatchDecompileSelection = (
  delivered: unknown,
): z.input<typeof batchDecompileViewRequestSchema> | undefined => {
  if (
    typeof delivered !== "object" ||
    delivered === null ||
    !("kind" in delivered) ||
    delivered.kind !== "batch-decompile"
  )
    return undefined;
  const page = deliveredPageSchema.safeParse(delivered);
  if (!page.success) return undefined;
  const { view, items = [] } = page.data;
  if (view.collection === "pseudocode")
    return view.limit > 1
      ? { ...view, limit: Math.floor(view.limit / 2) }
      : undefined;
  if (items.length > 1) return { ...view, limit: Math.floor(items.length / 2) };
  const [row] = items;
  return row?.status === "ok" && view.include_pseudocode
    ? { kind: view.kind, collection: "pseudocode", index: row.index }
    : undefined;
};
