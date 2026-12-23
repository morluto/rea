import { isRecord } from "../../kernel/isRecord.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import {
  committedProviderSchema,
  type CommittedProviderIdentity,
} from "../analysisProfile.js";
import {
  batchDecompileResultSchema,
  batchProcedureIdentitySchema,
  type BatchDecompileItem,
  type BatchDecompileResult,
  type BatchProcedureIdentity,
} from "../native/batchDecompile.js";
import {
  compactStandaloneProcedure,
  compactBatchRow,
  shorterCompactSelection,
  COMPACT_ERROR_NOTICE,
} from "./batchDecompileDiagnostics.js";
import {
  batchDecompileViewRequestSchema,
  type BatchDecompileViewRequest,
  type standaloneCompactProcedureSchema,
  batchDecompileRowSchema,
} from "./batchDecompileViewSchemas.js";
import { ok } from "../result.js";
import {
  boundedViewLimitations,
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
import { byteBoundedAnalysisTextPage } from "./analysisViewText.js";
import { filterSet } from "./selectViewRows.js";

const OPERATION = "batch_decompile" as const;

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

const compactItemRow = (
  item: BatchDecompileItem,
  index: number,
  includePseudocode: boolean,
) => compactBatchRow(itemRow(item, index, includePseudocode));

const pseudocodeRefusal = (message: string) =>
  invalidAnalysisView(message, "index");

const batchViewMetadata = (
  parent: AnalysisViewParent,
  batch: BatchDecompileResult,
  unknownIdentity: number,
  {
    pageOmission,
    compactErrors,
  }: { pageOmission?: string | undefined; compactErrors?: boolean },
) => ({
  ...viewParentIdentity(parent, OPERATION),
  artifact: parent.artifact ?? null,
  limitations: boundedViewLimitations(parent),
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
    ...(compactErrors && pageOmission === undefined
      ? [COMPACT_ERROR_NOTICE]
      : []),
  ]),
});
const batchSummary = (
  parent: AnalysisViewParent,
  batch: BatchDecompileResult,
  pageOmission?: string,
) => {
  const context = batchContext(parent, batch);
  const summary = summarizeBatch(batch.items);
  const shared = batchViewMetadata(
    parent,
    batch,
    summary.procedures.unknown_identity,
    { pageOmission },
  );
  const response = completeSummaryView(
    shared,
    { kind: "summary" },
    {
      ...context,
      ...summary,
      limitation_count: new Set(parent.limitations).size,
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
const projectItemPage = (
  batch: BatchDecompileResult,
  view: Extract<BatchDecompileViewRequest, { collection: "items" }>,
  shared: ReturnType<typeof batchViewMetadata>,
  context: ReturnType<typeof batchContext>,
) => {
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
  const { error_detail, ...restView } = view;
  const pageFor = <Request extends typeof view, Row>(
    request: Request,
    rowFor: (
      item: BatchDecompileItem,
      index: number,
      includePseudocode: boolean,
    ) => Row,
  ) => {
    const envelope = {
      kind: "batch-decompile" as const,
      view: request,
      ...shared,
      ...context,
    };
    return ok({
      ...envelope,
      ...selectViewPageWithSingleRowFallback(
        batch.items,
        request,
        {
          matches,
          project: (item, index) =>
            rowFor(item, index, request.include_pseudocode),
          candidateIndices: indices,
        },
        envelope,
        "batch decompile item",
      ),
    });
  };
  return error_detail === "compact"
    ? pageFor({ ...restView, error_detail: "compact" as const }, compactItemRow)
    : pageFor(
        error_detail === undefined
          ? restView
          : { ...restView, error_detail: "complete" as const },
        itemRow,
      );
};
export const projectBatchDecompileView = createReportProjector(
  batchDecompileResultSchema,
  ["summary", "batch-decompile"],
  "batch_decompile Evidence supports summary and batch-decompile views of items or pseudocode.",
  (parent, view: SummaryAnalysisView | BatchDecompileViewRequest, batch) => {
    if (view.kind === "summary") return batchSummary(parent, batch);
    const context = batchContext(parent, batch);
    let unknownIdentity = 0;
    for (const { procedure } of batch.items)
      if (procedure.status === "unknown") unknownIdentity++;

    const shared = batchViewMetadata(parent, batch, unknownIdentity, {
      compactErrors: view.error_detail === "compact",
    });
    if (view.collection === "items")
      return projectItemPage(batch, view, shared, context);
    const item = batch.items[view.index];
    if (item === undefined)
      return pseudocodeRefusal(
        `Item ${String(view.index)} is outside this batch of ${String(batch.items.length)}.`,
      );
    if (item.status !== "ok")
      return pseudocodeRefusal(
        `Item ${String(view.index)} has status ${item.status} and no pseudocode; read its reason or error and limitations through the items collection.`,
      );
    const { error_detail, ...restView } = view;
    const pageFor = <
      Request extends typeof view,
      Procedure extends
        | BatchProcedureIdentity
        | z.output<typeof standaloneCompactProcedureSchema>,
    >(
      request: Request,
      procedure: Procedure,
    ) => {
      const base = {
        kind: "batch-decompile" as const,
        view: request,
        ...shared,
        ...context,
      };
      const identity = {
        index: view.index,
        address: item.address,
        procedure,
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
        return batchSummary(
          parent,
          batch,
          `This batch summary replaces the pseudocode page for item ${String(view.index)} because its metadata fills the analysis-view byte allowance. Read or export the parent Evidence to recover the complete pseudocode and procedure identity. To page Evidence JSON, use the same source with view kind evidence-json.`,
        );
      return ok(result);
    };
    return error_detail === "compact"
      ? pageFor(
          { ...restView, error_detail: "compact" as const },
          compactStandaloneProcedure(item.procedure),
        )
      : pageFor(
          error_detail === undefined
            ? restView
            : { ...restView, error_detail: "complete" as const },
          item.procedure,
        );
  },
);

const deliveredPageSchema = z.object({
  view: batchDecompileViewRequestSchema,
  items: z
    .array(z.looseObject({ index: z.int(), status: z.string() }))
    .optional(),
  item: z.object({ procedure: z.unknown() }).optional(),
});

export const smallerBatchDecompileSelection = (
  delivered: unknown,
): z.input<typeof batchDecompileViewRequestSchema> | undefined => {
  if (!isRecord(delivered) || delivered.kind !== "batch-decompile")
    return undefined;
  const page = deliveredPageSchema.safeParse(delivered);
  if (!page.success) return undefined;
  const { view, items = [], item } = page.data;
  if (view.collection === "pseudocode") {
    if (view.error_detail !== "compact") {
      const identity = batchProcedureIdentitySchema.safeParse(item?.procedure);
      if (identity.success) {
        const compact = shorterCompactSelection(
          view,
          identity.data,
          compactStandaloneProcedure(identity.data),
        );
        if (compact !== undefined) return compact;
      }
    }
    return view.limit > 1
      ? { ...view, limit: Math.floor(view.limit / 2) }
      : undefined;
  }
  if (items.length > 1) return { ...view, limit: Math.floor(items.length / 2) };
  const [row] = items;
  if (row?.status === "ok" && view.include_pseudocode)
    return {
      kind: view.kind,
      collection: "pseudocode",
      index: row.index,
      ...(view.error_detail === "compact"
        ? { error_detail: "compact" as const }
        : {}),
    };
  if (row === undefined || view.error_detail === "compact") return undefined;
  const complete = batchDecompileRowSchema.safeParse(row);
  return complete.success
    ? shorterCompactSelection(
        view,
        complete.data,
        compactBatchRow(complete.data),
      )
    : undefined;
};
