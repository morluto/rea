import { z } from "zod";

import { selectViewRowsSteps } from "./analysisView/selectViewRows.js";
import {
  compareUtf16Strings,
  containsSurrogateCodeUnit,
  sortByStringKey,
  sortRowsSteps,
  uniqueSorted,
} from "./canonicalOrdering.js";
import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";
import { digestSchema, prefixedDigestSchema } from "./digests.js";
import {
  evidenceLocalTarget,
  evidenceSchema,
  indexEvidenceById,
  isImmutableEvidence,
  type Evidence,
} from "./evidence.js";
import type { EvidenceBundle } from "./evidenceBundle.js";
import type { InvestigationStatistics } from "./investigationLifecycle.js";
import { annotatedDossierMetadataSchema } from "./native/nativeFunctionAnnotations.js";
import { nativeValueFlowMetadataSchema } from "./native/nativeValueFlow.js";

export interface EvidenceInspectionRecords {
  readonly records: readonly Evidence[];
  readonly unknownRevisions: number;
}

export interface EvidenceOperationInspection extends EvidenceInspectionRecords {
  readonly total: number;
  hasEvidence(id: string): boolean;
}

export const evidenceRecordFiltersSchema = z.strictObject({
  evidence_id: prefixedDigestSchema("ev").optional(),
  operation: z.string().min(1).optional(),
  target_sha256: digestSchema.optional(),
  analysis_profile_digest: digestSchema.optional(),
  procedure_address: z.string().min(1).optional(),
});
export type EvidenceRecordFilters = z.infer<typeof evidenceRecordFiltersSchema>;

const countSchema = z.int().nonnegative();

export const EVIDENCE_SUMMARY_SELECTION_LIMIT = 64;

const nativeMetadataSchema = z.object({
  procedure: z.object({ address: z.string(), name: z.string().nullish() }),
  native_value_flow: z.unknown().optional(),
});

const nativeMetadataFor = (evidence: Evidence) =>
  evidence.operation === "analyze_function"
    ? nativeMetadataSchema
    : evidence.operation === "annotate_native_function"
      ? annotatedDossierMetadataSchema
      : undefined;

const nativeSummarySchema = z.discriminatedUnion("available", [
  z.strictObject({
    available: z.literal(true),
    procedure_address: z.string(),
    procedure_name: z.string().nullable(),
    value_flow: z.discriminatedUnion("status", [
      z.strictObject({
        status: z.literal("observed"),
        truncated: z.boolean(),
        omitted_operations_lower_bound: countSchema,
        known_omitted_inputs: countSchema,
        known_omitted_edges: countSchema,
      }),
      z.strictObject({ status: z.literal("unavailable"), reason: z.string() }),
      z.strictObject({ status: z.literal("not-recorded") }),
      z.strictObject({ status: z.literal("unknown"), reason: z.string() }),
    ]),
  }),
  z.strictObject({
    available: z.literal(false),
    reason: z.enum(["different-operation", "not-recorded-or-incompatible"]),
  }),
]);

export const evidenceBundleSummarySchema = z.strictObject({
  kind: z.literal("evidence-bundle-summary"),
  filters: z.record(z.string(), z.string()),
  total_retained_records: countSchema,
  matching_records: countSchema.describe(
    "Every matching record, including records outside the selected metadata page.",
  ),
  unknown_revisions: countSchema,
  direct_links: countSchema.describe(
    "Distinct evidence_links of every matching record, including records outside the selected metadata page; detail links names them.",
  ),
  missing_direct_links: countSchema.describe(
    "Those direct links whose records this session or bundle does not retain. Zero establishes no transitive closure or analysis coverage.",
  ),
  records: z.array(
    z.strictObject({
      evidence_id: evidenceSchema.shape.evidence_id,
      subject: evidenceSchema.shape.subject,
      provider: evidenceSchema.shape.provider,
      operation: evidenceSchema.shape.operation,
      confidence: evidenceSchema.shape.confidence,
      authority: evidenceSchema.shape.authority,
      analysis_profile_digest: digestSchema.nullable(),
      retention: z.literal("complete-record"),
      limitation_count: countSchema,
      native_dossier: nativeSummarySchema,
    }),
  ),
  page: z
    .strictObject({
      offset: countSchema,
      limit: z.int().positive(),
      next_offset: countSchema.nullable(),
    })
    .exactOptional()
    .describe(
      "Present only when offset or limit is supplied. Metadata rows follow matching Evidence ID order; matching-record and link totals cover every match.",
    ),
});
export type EvidenceBundleSummary = z.infer<typeof evidenceBundleSummarySchema>;

type NativeMetadata = z.infer<typeof nativeMetadataSchema>;

const readNativeMetadata = (evidence: Evidence) => {
  const parsed = nativeMetadataFor(evidence)?.safeParse(
    evidence.normalized_result,
  );
  return parsed?.success ? parsed.data : undefined;
};

const nativeSummary = (
  evidence: Evidence,
  native = readNativeMetadata(evidence),
): z.infer<typeof nativeSummarySchema> => {
  if (native === undefined)
    return {
      available: false,
      reason:
        nativeMetadataFor(evidence) === undefined
          ? "different-operation"
          : "not-recorded-or-incompatible",
    };
  const flow =
    native.native_value_flow == null
      ? undefined
      : nativeValueFlowMetadataSchema.safeParse(native.native_value_flow);
  return {
    available: true,
    procedure_address: native.procedure.address,
    procedure_name: native.procedure.name ?? null,
    value_flow:
      flow === undefined
        ? { status: "not-recorded" }
        : !flow.success
          ? {
              status: "unknown",
              reason: "Value-flow metadata has an incompatible representation.",
            }
          : flow.data.available
            ? {
                status: "observed",
                truncated: flow.data.truncated,
                omitted_operations_lower_bound:
                  flow.data.omitted_operations_lower_bound,
                known_omitted_inputs: flow.data.known_omitted_inputs,
                known_omitted_edges: flow.data.known_omitted_edges,
              }
            : { status: "unavailable", reason: flow.data.reason },
  };
};

const selectedFilters = (
  filters: EvidenceRecordFilters,
): Record<string, string> => {
  const selected: Record<string, string> = {};
  for (const [field, value] of Object.entries(filters))
    if (value !== undefined) selected[field] = value;
  return selected;
};

const matchEvidence = (
  evidence: Evidence,
  filters: EvidenceRecordFilters,
): NativeMetadata | false | undefined => {
  if (
    (filters.evidence_id !== undefined &&
      filters.evidence_id !== evidence.evidence_id) ||
    (filters.operation !== undefined &&
      filters.operation !== evidence.operation) ||
    (filters.target_sha256 !== undefined &&
      filters.target_sha256 !== evidenceLocalTarget(evidence)?.sha256) ||
    (filters.analysis_profile_digest !== undefined &&
      filters.analysis_profile_digest !== evidence.analysis_profile?.digest)
  )
    return false;
  if (filters.procedure_address === undefined) return undefined;
  const metadata = readNativeMetadata(evidence);
  return metadata?.procedure.address === filters.procedure_address
    ? metadata
    : false;
};

const nextOffset = (end: number, matching: number): number | null =>
  end < matching ? end : null;

interface EvidenceRecordPage {
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

export interface EvidenceRecordLookup {
  evidenceForAnalysis(id: string): Evidence | undefined;
  hasEvidence(id: string): boolean;
  captureEvidenceMembership(): EvidenceMembershipSnapshot;
  ownsEvidenceMembership?(records: readonly Evidence[]): boolean;
  investigationStatistics(): InvestigationStatistics;
  evidenceInspectionRecords(operation?: string): EvidenceInspectionRecords;
  evidenceInspectionRecordsSteps(
    checkpoint: () => boolean,
  ): Generator<void, EvidenceInspectionRecords>;
  evidenceOperationInspectionSteps(
    operation: string,
    checkpoint: () => boolean,
  ): Generator<void, EvidenceOperationInspection>;
}

export type EvidenceMembershipSnapshot = () =>
  | { has(id: string): boolean }
  | Iterable<string>;

type EvidenceRecordSource =
  | EvidenceInspectionRecords
  | Pick<EvidenceBundle, "records" | "unknowns">
  | EvidenceRecordLookup;

const recordSource = (
  source: EvidenceRecordSource,
  id?: string,
  operation?: string,
) => {
  if ("evidenceForAnalysis" in source) {
    const hasEvidence = (link: string) => source.hasEvidence(link);
    if (id === undefined) {
      const { records, unknownRevisions } =
        source.evidenceInspectionRecords(operation);
      const total =
        operation === undefined
          ? records.length
          : source.investigationStatistics().evidence_records;
      return { records, total, unknownRevisions, hasEvidence };
    }
    const record = source.evidenceForAnalysis(id);
    const statistics = source.investigationStatistics();
    return {
      records: record === undefined ? [] : [record],
      total: statistics.evidence_records,
      unknownRevisions: statistics.unknown_revisions,
      hasEvidence,
    };
  }
  let retained: ReadonlySet<string> | undefined;
  const hasEvidence = (link: string): boolean => {
    retained ??= new Set(source.records.map(({ evidence_id: id }) => id));
    return retained.has(link);
  };
  return {
    records: source.records,
    total: source.records.length,
    unknownRevisions:
      "unknownRevisions" in source
        ? source.unknownRevisions
        : source.unknowns.length,
    hasEvidence,
  };
};

const rosterHasEvidence = (
  records: readonly Evidence[],
  link: string,
): boolean => {
  let start = 0;
  let end = records.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    const id = records[middle]!.evidence_id;
    if (id === link) return true;
    if (compareUtf16Strings(id, link) < 0) start = middle + 1;
    else end = middle;
  }
  return false;
};

function* recordPageSource(
  source: EvidenceRecordSource,
  filters: EvidenceRecordFilters,
  cooperative: boolean,
) {
  const { evidence_id: id, operation } = filters;
  if (cooperative && id === undefined && "evidenceForAnalysis" in source) {
    const checkpoint = inspectionCheckpoint(true);
    if (operation !== undefined)
      return {
        bundle: yield* source.evidenceOperationInspectionSteps(
          operation,
          checkpoint,
        ),
        membershipSource: undefined,
      };
    const { records, unknownRevisions } =
      yield* source.evidenceInspectionRecordsSteps(checkpoint);
    return {
      bundle: {
        records,
        total: records.length,
        unknownRevisions,
        hasEvidence: (link: string) =>
          source.ownsEvidenceMembership?.(records) === true
            ? source.hasEvidence(link)
            : rosterHasEvidence(records, link),
      },
      membershipSource: undefined,
    };
  }
  return {
    bundle: recordSource(source, id, operation),
    membershipSource: cooperative ? source : undefined,
  };
}

const distinctSummaryLinks = (links: readonly string[]) =>
  links.length < 2 ? links : new Set(links);

const summaryLinkTargets = new WeakMap<
  readonly Evidence[],
  ReadonlyMap<string, number> | null
>();

const retainedLinkTargets = (
  records: readonly Evidence[],
): ReadonlyMap<string, number> | undefined => {
  const cached = summaryLinkTargets.get(records);
  if (cached != null) return cached;
  if (!Object.isFrozen(records)) return undefined;
  if (cached === undefined) {
    summaryLinkTargets.set(records, null);
    return undefined;
  }
  if (!records.every(isImmutableEvidence)) return undefined;
  const targets = new Map<string, number>();
  for (const record of records) {
    const links = record.evidence_links;
    for (const id of distinctSummaryLinks(links))
      targets.set(id, (targets.get(id) ?? 0) + 1);
  }
  summaryLinkTargets.set(records, targets);
  return targets;
};

interface SummaryLinkTotals {
  readonly directLinks: number;
  readonly missingDirectLinks: number;
}

const ledgerTotals = new WeakMap<readonly Evidence[], SummaryLinkTotals>();

const resolveLinkTotals = (
  records: readonly Evidence[],
  hasEvidence: (id: string) => boolean,
): SummaryLinkTotals | undefined => {
  const targets = retainedLinkTargets(records);
  if (targets === undefined) return undefined;
  let directLinks = 0;
  let missingDirectLinks = 0;
  for (const [id, count] of targets) {
    directLinks += count;
    if (!hasEvidence(id)) missingDirectLinks += count;
  }
  return { directLinks, missingDirectLinks };
};

const summaryRow = (
  evidence: Evidence,
  native?: NativeMetadata,
): EvidenceBundleSummary["records"][number] => ({
  evidence_id: evidence.evidence_id,
  subject: evidence.subject,
  provider: evidence.provider,
  operation: evidence.operation,
  confidence: evidence.confidence,
  authority: evidence.authority,
  analysis_profile_digest: evidence.analysis_profile?.digest ?? null,
  retention: "complete-record",
  limitation_count: evidence.limitations.length,
  native_dossier: nativeSummary(evidence, native),
});

export const EVIDENCE_INSPECTION_CHECKPOINT_INTERVAL = 256;

const inspectionCheckpoint = (cooperative: boolean) => {
  let remaining = EVIDENCE_INSPECTION_CHECKPOINT_INTERVAL;
  return () => {
    if (!cooperative || --remaining > 0) return false;
    remaining = EVIDENCE_INSPECTION_CHECKPOINT_INTERVAL;
    return true;
  };
};

const directLinkMembership = (
  source: EvidenceRecordSource | undefined,
  hasEvidence: (id: string) => boolean,
  checkpoint: () => boolean,
) => {
  let membership =
    source !== undefined && "evidenceForAnalysis" in source
      ? source.captureEvidenceMembership()
      : undefined;
  let retained: { has(id: string): boolean } | undefined;
  function* pause(): Generator<void> {
    yield;
    if (membership === undefined) return;
    const snapshot = membership();
    if ("has" in snapshot) {
      retained = snapshot;
      return;
    }
    const retainedIds = new Set<string>();
    for (const id of snapshot) {
      retainedIds.add(id);
      if (checkpoint()) yield;
    }
    retained = retainedIds;
    membership = undefined;
  }
  return {
    pause,
    hasEvidence: (id: string) => retained?.has(id) ?? hasEvidence(id),
  };
};

export const summarizeEvidenceBundle = (
  source: EvidenceRecordSource,
  filters?: EvidenceRecordFilters,
  options?: EvidenceRecordPage,
): EvidenceBundleSummary => {
  const step = summarizeEvidenceBundleSteps(source, filters, options).next();
  if (!step.done) throw new Error("Synchronous Evidence summary yielded");
  return step.value;
};

export function* summarizeEvidenceBundleSteps(
  source: EvidenceRecordSource,
  filters: EvidenceRecordFilters = {},
  options: EvidenceRecordPage = {},
  cooperative = false,
): Generator<void, EvidenceBundleSummary> {
  const paged = options.offset !== undefined || options.limit !== undefined;
  // optional-fact-default: a request default for paging, not an observed fact.
  const offset = options.offset ?? 0;
  const limit = options.limit ?? EVIDENCE_SUMMARY_SELECTION_LIMIT;
  const records: EvidenceBundleSummary["records"] = [];
  const { bundle, membershipSource } = yield* recordPageSource(
    source,
    filters,
    cooperative,
  );
  let matchingRecords = 0;
  let directLinks = 0;
  let missingDirectLinks = 0;
  const selection = selectedFilters(filters);
  const unfilteredPage =
    paged &&
    filters.evidence_id === undefined &&
    filters.operation === undefined &&
    filters.target_sha256 === undefined &&
    filters.analysis_profile_digest === undefined &&
    filters.procedure_address === undefined &&
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    Number.isSafeInteger(limit) &&
    limit >= 0 &&
    ("evidenceForAnalysis" in source || "unknownRevisions" in source);
  const ownedSnapshot =
    unfilteredPage &&
    "evidenceForAnalysis" in source &&
    source.ownsEvidenceMembership?.(bundle.records) === true;
  const totals = !unfilteredPage
    ? undefined
    : ownedSnapshot
      ? ledgerTotals.get(bundle.records)
      : resolveLinkTotals(bundle.records, bundle.hasEvidence);
  if (totals !== undefined) {
    matchingRecords = bundle.records.length;
    directLinks = totals.directLinks;
    missingDirectLinks = totals.missingDirectLinks;
    for (const evidence of bundle.records.slice(offset, offset + limit))
      records.push(summaryRow(evidence));
  } else {
    const checkpoint = inspectionCheckpoint(cooperative);
    const { hasEvidence, pause } = directLinkMembership(
      membershipSource,
      bundle.hasEvidence,
      checkpoint,
    );
    for (const evidence of bundle.records) {
      if (checkpoint()) yield* pause();
      const native = matchEvidence(evidence, filters);
      if (native === false) continue;
      const links = evidence.evidence_links;
      const seenLinks = links.length > 1 ? new Set<string>() : undefined;
      for (const link of links) {
        if (checkpoint()) yield* pause();
        if (seenLinks?.has(link)) continue;
        seenLinks?.add(link);
        directLinks += 1;
        if (!hasEvidence(link)) missingDirectLinks += 1;
      }
      const selected =
        !paged || (matchingRecords >= offset && records.length < limit);
      matchingRecords += 1;
      if (!selected) continue;
      records.push(summaryRow(evidence, native));
    }
    if (ownedSnapshot)
      ledgerTotals.set(bundle.records, { directLinks, missingDirectLinks });
  }
  return {
    kind: "evidence-bundle-summary",
    filters: selection,
    total_retained_records: bundle.total,
    matching_records: matchingRecords,
    unknown_revisions: bundle.unknownRevisions,
    direct_links: directLinks,
    missing_direct_links: missingDirectLinks,
    records,
    ...(paged
      ? {
          page: {
            offset,
            limit,
            next_offset: nextOffset(offset + records.length, matchingRecords),
          },
        }
      : {}),
  };
}

export const EVIDENCE_RECORD_SELECTION_LIMIT = 8;

const EVIDENCE_RECORD_SELECTION_LIMITATIONS = [
  "Selected records are retained historical observations; they do not establish current live provider or database state.",
  "A record selection is not an Evidence bundle: it omits manifests and residual unknowns and cannot be imported. Use export_evidence_bundle for a portable bundle.",
] as const;

export const evidenceRecordSelectionSchema = z.strictObject({
  kind: z.literal("evidence-record-selection"),
  filters: z.record(z.string(), z.string()),
  total_retained_records: countSchema,
  matching_records: countSchema,
  offset: countSchema,
  limit: z.int().positive(),
  next_offset: countSchema.nullable(),
  records: z.array(evidenceSchema),
  missing_evidence_links: z
    .array(prefixedDigestSchema("ev"))
    .describe(
      "Direct evidence_links of the returned records that this session or bundle does not retain; links are not traversed.",
    ),
  limitations: z.array(z.string()),
});
export type EvidenceRecordSelection = z.infer<
  typeof evidenceRecordSelectionSchema
>;

export const selectEvidenceRecords = (
  source: EvidenceRecordSource,
  filters?: EvidenceRecordFilters,
  page?: EvidenceRecordPage,
): EvidenceRecordSelection => {
  const step = selectEvidenceRecordSteps(source, filters, page).next();
  if (!step.done)
    throw new Error("Synchronous Evidence record selection yielded");
  return step.value;
};

export function* selectEvidenceRecordSteps(
  source: EvidenceRecordSource,
  filters: EvidenceRecordFilters = {},
  page: EvidenceRecordPage = {},
  cooperative = false,
): Generator<void, EvidenceRecordSelection> {
  // optional-fact-default: a request default for paging, not an observed fact.
  const offset = page.offset ?? 0;
  const limit = page.limit ?? EVIDENCE_RECORD_SELECTION_LIMIT;
  const selected = selectedFilters(filters);
  const { bundle, membershipSource } = yield* recordPageSource(
    source,
    filters,
    cooperative,
  );
  const unfiltered =
    Object.keys(selected).length === 0 &&
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    Number.isSafeInteger(limit) &&
    limit >= 0;
  const steps = selectViewRowsSteps(
    bundle.records,
    { offset, limit },
    unfiltered
      ? undefined
      : (evidence) => matchEvidence(evidence, filters) !== false,
    (evidence) => evidence,
    undefined,
    cooperative ? EVIDENCE_INSPECTION_CHECKPOINT_INTERVAL : undefined,
  );
  const membership =
    membershipSource !== undefined && "evidenceForAnalysis" in membershipSource
      ? membershipSource.captureEvidenceMembership()
      : undefined;
  const checkpoint = inspectionCheckpoint(cooperative);
  function* pause(): Generator<
    void,
    ReturnType<EvidenceMembershipSnapshot> | undefined
  > {
    yield;
    return membership?.();
  }
  let retained: ReturnType<EvidenceMembershipSnapshot> | undefined;
  let selection = steps.next();
  while (!selection.done) {
    retained = yield* pause();
    selection = steps.next();
  }
  const { rows: records, total: matching } = selection.value;
  const linkPresence = new Map<string, boolean>();
  for (const record of records) {
    for (const id of record.evidence_links) {
      if (checkpoint()) retained = yield* pause();
      if (linkPresence.has(id)) continue;
      const present =
        retained === undefined
          ? bundle.hasEvidence(id)
          : "has" in retained && retained.has(id);
      linkPresence.set(id, present);
    }
  }
  if (retained !== undefined && !("has" in retained)) {
    for (const id of retained) {
      linkPresence.delete(id);
      if (linkPresence.size === 0) break;
      if (checkpoint()) yield;
    }
  }
  const missing: string[] = [];
  let compareIds = compareUtf16Strings;
  for (const [id, present] of linkPresence) {
    if (checkpoint()) yield;
    if (present) continue;
    if (containsSurrogateCodeUnit(id)) compareIds = compareUnicodeCodePoints;
    missing.push(id);
  }
  return {
    kind: "evidence-record-selection",
    filters: selected,
    total_retained_records: bundle.total,
    matching_records: matching,
    offset,
    limit,
    next_offset: nextOffset(offset + records.length, matching),
    records,
    missing_evidence_links: yield* sortRowsSteps(
      missing,
      compareIds,
      cooperative ? checkpoint : undefined,
    ),
    limitations: [...EVIDENCE_RECORD_SELECTION_LIMITATIONS],
  };
}

export const evidenceLinkTraversalSchema = z.enum([
  "direct",
  "retained-closure",
]);
export const evidenceLinkStatusFilterSchema = z.enum([
  "missing",
  "retained",
  "all",
]);

export const EVIDENCE_LINK_INSPECTION_LIMIT = 64;

const EVIDENCE_LINK_INSPECTION_LIMITATIONS = [
  "Link status is membership in this session or bundle: missing means absent here, not nonexistent, and neither status describes analysis coverage or a record's meaning.",
] as const;

export const evidenceLinkInspectionSchema = z.strictObject({
  kind: z.literal("evidence-link-inspection"),
  filters: z.record(z.string(), z.string()),
  traversal: evidenceLinkTraversalSchema,
  linked_evidence_id: prefixedDigestSchema("ev").exactOptional(),
  link_status: evidenceLinkStatusFilterSchema,
  total_retained_records: countSchema,
  matching_records: countSchema,
  examined_records: countSchema.describe(
    "Retained records whose evidence_links were read: the matching records, plus those reached through retained links when traversal is retained-closure.",
  ),
  links: z
    .strictObject({
      total: countSchema,
      retained: countSchema,
      missing: countSchema,
    })
    .describe(
      "Every link read from the examined records that matches linked_evidence_id when supplied, before link_status and paging.",
    ),
  // domain-vocabulary: whether every direct evidence_link in the walked subgraph is retained in this bundle, not analysis coverage.
  retained_closure: z
    .enum(["complete", "incomplete"])
    .nullable()
    .describe(
      "With retained-closure traversal, incomplete means an outgoing link could not be followed, so what lies beyond it remains unknown. This covers every examined link, independently of linked_evidence_id and link_status. Null for direct traversal or an empty selection, which make no closure claim.",
    ),
  offset: countSchema,
  limit: z.int().positive(),
  matching_links: countSchema,
  next_offset: countSchema.nullable(),
  rows: z.array(
    z.strictObject({
      evidence_id: prefixedDigestSchema("ev"),
      linked_evidence_id: prefixedDigestSchema("ev"),
      status: z.enum(["retained", "missing"]),
    }),
  ),
  limitations: z.array(z.string()),
});
export type EvidenceLinkInspection = z.infer<
  typeof evidenceLinkInspectionSchema
>;

const linkSource = (source: EvidenceRecordSource, evidenceId?: string) => {
  if ("evidenceForAnalysis" in source) {
    const bundle = recordSource(source, evidenceId);
    return {
      ...bundle,
      uniqueRecords: () =>
        evidenceId !== undefined ||
        bundle.records.every(
          (record, index, records) =>
            index === 0 || records[index - 1]!.evidence_id < record.evidence_id,
        ),
      getEvidence: (id: string) => source.evidenceForAnalysis(id),
    };
  }
  const retained = indexEvidenceById(source.records);
  return {
    records: source.records,
    total: source.records.length,
    uniqueRecords: () => retained.size === source.records.length,
    hasEvidence: (id: string) => retained.has(id),
    getEvidence: (id: string) => retained.get(id),
  };
};

type EvidenceLinkOptions = EvidenceRecordPage & {
  readonly traversal?: z.infer<typeof evidenceLinkTraversalSchema> | undefined;
  readonly linkStatus?:
    | z.infer<typeof evidenceLinkStatusFilterSchema>
    | undefined;
  readonly linkedEvidenceId?: string | undefined;
};

const retainedLinkClosure = (
  source: EvidenceRecordSource,
  bundle: ReturnType<typeof linkSource>,
  checkpoint: () => boolean,
) => {
  let snapshot:
    | {
        readonly records: readonly Evidence[];
        readonly byId: ReadonlyMap<string, Evidence>;
      }
    | undefined;
  const getEvidence = (id: string) =>
    snapshot === undefined ? bundle.getEvidence(id) : snapshot.byId.get(id);
  const hasEvidence = (id: string) =>
    snapshot === undefined ? bundle.hasEvidence(id) : snapshot.byId.has(id);
  function* pause(): Generator<void> {
    if (snapshot !== undefined || !("evidenceForAnalysis" in source)) {
      yield;
      return;
    }
    const { records } = source.evidenceInspectionRecords();
    yield;
    const byId = new Map<string, Evidence>();
    for (const record of records) {
      byId.set(record.evidence_id, record);
      if (checkpoint()) yield;
    }
    snapshot = { records, byId };
  }
  function* followRetainedLinks(
    pending: Evidence[],
    examined: Set<string>,
    reached?: Evidence[],
  ): Generator<void> {
    while (pending.length > 0) {
      if (checkpoint()) yield* pause();
      const record = pending.pop();
      if (record === undefined) break;
      for (const link of record.evidence_links) {
        if (checkpoint()) yield* pause();
        if (examined.has(link)) continue;
        const linked = getEvidence(link);
        if (linked === undefined) continue;
        examined.add(link);
        pending.push(linked);
        reached?.push(linked);
      }
    }
  }
  return {
    pause,
    hasEvidence,
    getEvidence,
    followRetainedLinks,
    records: () => snapshot?.records,
  };
};

const evidenceLinkScan = (
  source: EvidenceRecordSource,
  filters: EvidenceRecordFilters,
  traversal: EvidenceLinkInspection["traversal"],
  cooperative: boolean,
) => {
  const evidenceId = filters.evidence_id;
  const pointLookup =
    evidenceId !== undefined && "evidenceForAnalysis" in source
      ? source
      : undefined;
  const bundle = linkSource(source, evidenceId);
  const checkpoint = inspectionCheckpoint(cooperative);
  const closure =
    traversal === "retained-closure"
      ? retainedLinkClosure(source, bundle, checkpoint)
      : undefined;
  const { hasEvidence, pause } =
    closure ??
    directLinkMembership(
      cooperative ? source : undefined,
      bundle.hasEvidence,
      checkpoint,
    );
  const allRoots =
    closure !== undefined && Object.keys(selectedFilters(filters)).length === 0;
  function* selectRecords() {
    if (closure === undefined && bundle.uniqueRecords())
      return { ordered: bundle.records, examined: undefined, matching: 0 };
    const examined = new Set<string>();
    const pending: Evidence[] = [];
    for (const evidence of bundle.records) {
      if (checkpoint()) yield* pause();
      if (matchEvidence(evidence, filters) === false) continue;
      examined.add(evidence.evidence_id);
      if (closure !== undefined && !allRoots) pending.push(evidence);
    }
    const matching = examined.size;
    const reached: Evidence[] = [];
    if (closure !== undefined && pending.length > 0)
      yield* closure.followRetainedLinks(
        pending,
        examined,
        pointLookup === undefined ? undefined : reached,
      );
    const ordered =
      pointLookup === undefined || reached.length === 0
        ? bundle.records
        : examined.size * 2 >= bundle.total
          ? (closure?.records() ??
            pointLookup.evidenceInspectionRecords().records)
          : sortByStringKey([...bundle.records, ...reached], "evidence_id");
    return { ordered, examined, matching };
  }
  return {
    total: bundle.total,
    checkpoint,
    pause,
    hasEvidence,
    selectRecords,
    unfilteredClosure: allRoots ? closure : undefined,
  };
};

function* orderEvidenceLinks(
  links: readonly string[],
  checkpoint: () => boolean,
  pause: () => Generator<void>,
): Generator<void, string[]> {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const link of links) {
    if (checkpoint()) yield* pause();
    if (seen.has(link)) continue;
    seen.add(link);
    ordered.push(link);
  }
  const sorting = sortRowsSteps(ordered, compareUtf16Strings, checkpoint);
  for (;;) {
    const step = sorting.next();
    if (step.done) return step.value;
    yield* pause();
  }
}

export function* inspectEvidenceLinkSteps(
  source: EvidenceRecordSource,
  filters: EvidenceRecordFilters = {},
  options: EvidenceLinkOptions = {},
  cooperative = false,
): Generator<void, EvidenceLinkInspection> {
  const traversal = options.traversal ?? "direct";
  const linkedEvidenceId = options.linkedEvidenceId;
  const linkStatus =
    options.linkStatus ?? (linkedEvidenceId === undefined ? "missing" : "all");
  // optional-fact-default: a request default for paging, not an observed fact.
  const offset = options.offset ?? 0;
  const limit = options.limit ?? EVIDENCE_LINK_INSPECTION_LIMIT;
  const scan = evidenceLinkScan(source, filters, traversal, cooperative);
  const { checkpoint, pause, hasEvidence, unfilteredClosure } = scan;
  const selectedRecords = yield* scan.selectRecords();
  const { examined, ordered } = selectedRecords;
  let matching = selectedRecords.matching;
  const rows: EvidenceLinkInspection["rows"] = [];
  const counts = { total: 0, retained: 0, missing: 0 };
  let hasMissingLink = false;
  let matchingLinks = 0;
  for (const evidence of ordered) {
    if (checkpoint()) yield* pause();
    const id = evidence.evidence_id;
    if (examined === undefined) {
      if (matchEvidence(evidence, filters) === false) continue;
      matching += 1;
    } else if (!examined.has(id)) continue;
    const links = evidence.evidence_links;
    const orderedLinks =
      links.length < 2
        ? links
        : cooperative
          ? yield* orderEvidenceLinks(links, checkpoint, pause)
          : uniqueSorted(links);
    for (const link of orderedLinks) {
      if (checkpoint()) yield* pause();
      if (
        unfilteredClosure !== undefined &&
        examined !== undefined &&
        !examined.has(link)
      ) {
        const linked = unfilteredClosure.getEvidence(link);
        if (linked !== undefined) {
          examined.add(link);
          yield* unfilteredClosure.followRetainedLinks([linked], examined);
        }
      }
      const selected =
        linkedEvidenceId === undefined || link === linkedEvidenceId;
      if (!selected && traversal === "direct") continue;
      const status = hasEvidence(link) ? "retained" : "missing";
      if (status === "missing") hasMissingLink = true;
      if (!selected) continue;
      counts.total += 1;
      counts[status] += 1;
      if (linkStatus !== "all" && linkStatus !== status) continue;
      if (matchingLinks >= offset && rows.length < limit)
        rows.push({ evidence_id: id, linked_evidence_id: link, status });
      matchingLinks += 1;
    }
  }
  return {
    kind: "evidence-link-inspection",
    filters: selectedFilters(filters),
    traversal,
    ...(linkedEvidenceId === undefined
      ? {}
      : { linked_evidence_id: linkedEvidenceId }),
    link_status: linkStatus,
    total_retained_records: scan.total,
    matching_records: matching,
    examined_records: examined?.size ?? matching,
    links: counts,
    retained_closure:
      traversal === "direct" || examined?.size === 0
        ? null
        : hasMissingLink
          ? "incomplete"
          : "complete",
    offset,
    limit,
    matching_links: matchingLinks,
    next_offset: nextOffset(offset + rows.length, matchingLinks),
    rows,
    limitations: [
      ...EVIDENCE_LINK_INSPECTION_LIMITATIONS,
      ...(linkedEvidenceId === undefined
        ? []
        : [
            "Referrers are direct citations from the examined retained records only; zero matches does not establish absence elsewhere or validate a conclusion.",
          ]),
    ],
  };
}

export const inspectEvidenceLinks = (
  source: EvidenceRecordSource,
  filters?: EvidenceRecordFilters,
  options?: EvidenceLinkOptions,
): EvidenceLinkInspection => {
  const steps = inspectEvidenceLinkSteps(source, filters, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};
