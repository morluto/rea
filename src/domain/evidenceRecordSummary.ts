import { z } from "zod";

import { uniqueSorted } from "./canonicalOrdering.js";
import { digestSchema, prefixedDigestSchema } from "./digests.js";
import {
  evidenceLocalTarget,
  evidenceSchema,
  indexEvidenceById,
  isImmutableEvidence,
  type Evidence,
} from "./evidence.js";
import type { EvidenceBundle } from "./evidenceBundle.js";
import { nativeValueFlowMetadataSchema } from "./native/nativeValueFlow.js";

export interface EvidenceInspectionRecords {
  readonly records: readonly Evidence[];
  readonly unknownRevisions: number;
}

interface EvidenceLinkCoverage {
  direct: number;
  missing: number;
}

const summaryCoverage = new WeakMap<
  readonly Evidence[],
  EvidenceLinkCoverage
>();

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

const nativeSummary = (
  evidence: Evidence,
): z.infer<typeof nativeSummarySchema> => {
  if (evidence.operation !== "analyze_function")
    return { available: false, reason: "different-operation" };
  const parsed = nativeMetadataSchema.safeParse(evidence.normalized_result);
  if (!parsed.success)
    return { available: false, reason: "not-recorded-or-incompatible" };
  const flow = nativeValueFlowMetadataSchema.safeParse(
    parsed.data.native_value_flow,
  );
  return {
    available: true,
    procedure_address: parsed.data.procedure.address,
    procedure_name: parsed.data.procedure.name ?? null,
    value_flow:
      parsed.data.native_value_flow == null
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

const matchEvidence = (evidence: Evidence, filters: EvidenceRecordFilters) => {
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
    return undefined;
  const native =
    filters.procedure_address === undefined
      ? undefined
      : nativeSummary(evidence);
  if (
    filters.procedure_address !== undefined &&
    (native?.available !== true ||
      filters.procedure_address !== native.procedure_address)
  )
    return undefined;
  return { evidence, native };
};

function* matchingEvidenceRecords(
  bundle: Pick<EvidenceInspectionRecords, "records">,
  filters: EvidenceRecordFilters,
) {
  for (const evidence of bundle.records) {
    const matched = matchEvidence(evidence, filters);
    if (matched !== undefined) yield matched;
  }
}

const nextOffset = (end: number, matching: number): number | null =>
  end < matching ? end : null;

interface EvidenceRecordPage {
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

const retainedEvidenceIds = (records: readonly Evidence[]) =>
  new Set(records.map(({ evidence_id: id }) => id));

const countDirectLinks = (
  evidence: Evidence,
  retained: ReadonlySet<string>,
  counts: EvidenceLinkCoverage,
): void => {
  if (evidence.evidence_links.length === 0) return;
  for (const link of new Set(evidence.evidence_links)) {
    counts.direct += 1;
    if (!retained.has(link)) counts.missing += 1;
  }
};

const countAllDirectLinks = (
  records: readonly Evidence[],
): EvidenceLinkCoverage => {
  const retained = retainedEvidenceIds(records);
  const counts = { direct: 0, missing: 0 };
  for (const evidence of records) countDirectLinks(evidence, retained, counts);
  return counts;
};

const unfilteredLinkCoverage = (
  records: readonly Evidence[],
): EvidenceLinkCoverage | undefined => {
  const existing = summaryCoverage.get(records);
  if (existing !== undefined) return existing;
  if (!Object.isFrozen(records) || !records.every(isImmutableEvidence))
    return undefined;
  const counts = countAllDirectLinks(records);
  summaryCoverage.set(records, counts);
  return counts;
};

const summaryRow = (
  evidence: Evidence,
  native = nativeSummary(evidence),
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
  native_dossier: native,
});

export const summarizeEvidenceBundle = (
  bundle:
    | EvidenceInspectionRecords
    | Pick<EvidenceBundle, "records" | "unknowns">,
  filters: EvidenceRecordFilters = {},
  options: EvidenceRecordPage = {},
): EvidenceBundleSummary => {
  const paged = options.offset !== undefined || options.limit !== undefined;
  // optional-fact-default: a request default for paging, not an observed fact.
  const offset = options.offset ?? 0;
  const limit = options.limit ?? EVIDENCE_SUMMARY_SELECTION_LIMIT;
  const selection = selectedFilters(filters);
  const memo =
    paged &&
    Object.keys(selection).length === 0 &&
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    Number.isSafeInteger(limit) &&
    limit >= 0 &&
    "unknownRevisions" in bundle
      ? unfilteredLinkCoverage(bundle.records)
      : undefined;
  const records: EvidenceBundleSummary["records"] = [];
  let matchingRecords = 0;
  let links: EvidenceLinkCoverage;
  if (memo !== undefined) {
    links = memo;
    matchingRecords = bundle.records.length;
    for (const evidence of bundle.records.slice(offset, offset + limit))
      records.push(summaryRow(evidence));
  } else {
    const retained = retainedEvidenceIds(bundle.records);
    links = { direct: 0, missing: 0 };
    for (const { evidence, native } of matchingEvidenceRecords(
      bundle,
      filters,
    )) {
      countDirectLinks(evidence, retained, links);
      const selected =
        !paged || (matchingRecords >= offset && records.length < limit);
      matchingRecords += 1;
      if (selected) records.push(summaryRow(evidence, native));
    }
  }
  return {
    kind: "evidence-bundle-summary",
    filters: selection,
    total_retained_records: bundle.records.length,
    matching_records: matchingRecords,
    unknown_revisions:
      "unknownRevisions" in bundle
        ? bundle.unknownRevisions
        : bundle.unknowns.length,
    direct_links: links.direct,
    missing_direct_links: links.missing,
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
};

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
  bundle: Pick<EvidenceInspectionRecords, "records">,
  filters: EvidenceRecordFilters = {},
  page: EvidenceRecordPage = {},
): EvidenceRecordSelection => {
  // optional-fact-default: a request default for paging, not an observed fact.
  const offset = page.offset ?? 0;
  const limit = page.limit ?? EVIDENCE_RECORD_SELECTION_LIMIT;
  const records: Evidence[] = [];
  let matching = 0;
  for (const { evidence } of matchingEvidenceRecords(bundle, filters)) {
    if (matching >= offset && records.length < limit) records.push(evidence);
    matching += 1;
  }
  const retained = new Set(bundle.records.map(({ evidence_id: id }) => id));
  return recordSelection(
    filters,
    offset,
    limit,
    records,
    matching,
    bundle.records.length,
    (id) => retained.has(id),
  );
};

export interface EvidenceRecordLookup {
  evidenceForAnalysis(id: string): Evidence | undefined;
  hasEvidence(id: string): boolean;
  retainedEvidenceCount(): number;
}

export const selectExactEvidenceRecord = (
  lookup: EvidenceRecordLookup,
  filters: EvidenceRecordFilters & { readonly evidence_id: string },
  page: EvidenceRecordPage,
): EvidenceRecordSelection => {
  // optional-fact-default: a request default for paging, not an observed fact.
  const offset = page.offset ?? 0;
  const limit = page.limit ?? EVIDENCE_RECORD_SELECTION_LIMIT;
  const evidence = lookup.evidenceForAnalysis(filters.evidence_id);
  const matched =
    evidence !== undefined && matchEvidence(evidence, filters) !== undefined;
  const records = matched && offset === 0 && limit > 0 ? [evidence] : [];
  return recordSelection(
    filters,
    offset,
    limit,
    records,
    Number(matched),
    lookup.retainedEvidenceCount(),
    (id) => lookup.hasEvidence(id),
  );
};

const recordSelection = (
  filters: EvidenceRecordFilters,
  offset: number,
  limit: number,
  records: Evidence[],
  matching: number,
  total: number,
  hasEvidence: (id: string) => boolean,
): EvidenceRecordSelection => {
  const missing = records.flatMap(({ evidence_links: links }) =>
    links.filter((link) => !hasEvidence(link)),
  );
  return {
    kind: "evidence-record-selection",
    filters: selectedFilters(filters),
    total_retained_records: total,
    matching_records: matching,
    offset,
    limit,
    next_offset: nextOffset(offset + records.length, matching),
    records,
    missing_evidence_links: uniqueSorted(missing),
    limitations: [...EVIDENCE_RECORD_SELECTION_LIMITATIONS],
  };
};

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

export const inspectEvidenceLinks = (
  bundle: Pick<EvidenceInspectionRecords, "records">,
  filters: EvidenceRecordFilters = {},
  options: EvidenceRecordPage & {
    readonly traversal?:
      | z.infer<typeof evidenceLinkTraversalSchema>
      | undefined;
    readonly linkStatus?:
      | z.infer<typeof evidenceLinkStatusFilterSchema>
      | undefined;
    readonly linkedEvidenceId?: string | undefined;
  } = {},
): EvidenceLinkInspection => {
  const traversal = options.traversal ?? "direct";
  const linkedEvidenceId = options.linkedEvidenceId;
  const linkStatus =
    options.linkStatus ?? (linkedEvidenceId === undefined ? "missing" : "all");
  // optional-fact-default: a request default for paging, not an observed fact.
  const offset = options.offset ?? 0;
  const limit = options.limit ?? EVIDENCE_LINK_INSPECTION_LIMIT;
  const retained = indexEvidenceById(bundle.records);
  const examined = new Set<string>();
  const pending: Evidence[] = [];
  for (const { evidence } of matchingEvidenceRecords(bundle, filters)) {
    examined.add(evidence.evidence_id);
    if (traversal === "retained-closure") pending.push(evidence);
  }
  const matching = examined.size;
  while (pending.length > 0) {
    const record = pending.pop();
    if (record === undefined) break;
    for (const link of record.evidence_links) {
      if (examined.has(link)) continue;
      const linked = retained.get(link);
      if (linked === undefined) continue;
      examined.add(link);
      pending.push(linked);
    }
  }
  const rows: EvidenceLinkInspection["rows"] = [];
  const counts = { total: 0, retained: 0, missing: 0 };
  let hasMissingLink = false;
  let matchingLinks = 0;
  for (const evidence of bundle.records) {
    const id = evidence.evidence_id;
    if (!examined.has(id)) continue;
    for (const link of uniqueSorted(evidence.evidence_links)) {
      const status = retained.has(link) ? "retained" : "missing";
      if (status === "missing") hasMissingLink = true;
      if (linkedEvidenceId !== undefined && link !== linkedEvidenceId) continue;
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
    total_retained_records: bundle.records.length,
    matching_records: matching,
    examined_records: examined.size,
    links: counts,
    retained_closure:
      traversal === "direct" || examined.size === 0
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
};
