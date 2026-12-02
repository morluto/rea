import { z } from "zod";

import { uniqueSorted } from "./canonicalOrdering.js";
import { digestSchema, prefixedDigestSchema } from "./digests.js";
import {
  evidenceLocalTarget,
  evidenceSchema,
  type Evidence,
} from "./evidence.js";
import type { EvidenceBundle } from "./evidenceBundle.js";
import { nativeValueFlowMetadataSchema } from "./native/nativeValueFlow.js";

/** Canonically ordered records and the committed Unknown revision count. */
export interface EvidenceInspectionRecords {
  readonly records: readonly Evidence[];
  readonly unknownRevisions: number;
}

/** Exact retained-record selectors; selection never resolves a provider address. */
export const evidenceRecordFiltersSchema = z.strictObject({
  evidence_id: prefixedDigestSchema("ev").optional(),
  operation: z.string().min(1).optional(),
  target_sha256: digestSchema.optional(),
  analysis_profile_digest: digestSchema.optional(),
  procedure_address: z.string().min(1).optional(),
});
export type EvidenceRecordFilters = z.infer<typeof evidenceRecordFiltersSchema>;

const countSchema = z.int().nonnegative();

/** Default metadata page size when the caller explicitly selects paging. */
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

/** Metadata for complete retained records, independent of analysis completeness. */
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
  // Read only producer metadata. Parsing the full dossier would allocate every
  // large collection merely to discover its already authenticated parent ID.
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

/** Caller-selected filters with omitted fields removed, echoed by every selection. */
const selectedFilters = (
  filters: EvidenceRecordFilters,
): Record<string, string> => {
  const selected: Record<string, string> = {};
  for (const [field, value] of Object.entries(filters))
    if (value !== undefined) selected[field] = value;
  return selected;
};

/** Apply the same filters to a scanned record or a point lookup. */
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

/** Scan in canonical bundle (Evidence ID) order. */
function* matchingEvidenceRecords(
  bundle: Pick<EvidenceInspectionRecords, "records">,
  filters: EvidenceRecordFilters,
) {
  for (const evidence of bundle.records) {
    const matched = matchEvidence(evidence, filters);
    if (matched !== undefined) yield matched;
  }
}

/** A record's distinct direct links; the Evidence schema does not deduplicate them. */
const directLinksOf = ({ evidence_links: links }: Evidence): string[] =>
  uniqueSorted(links);

/** Discover retained Evidence without reading or copying its complete payloads. */
export const summarizeEvidenceBundle = (
  bundle:
    | EvidenceInspectionRecords
    | Pick<EvidenceBundle, "records" | "unknowns">,
  filters: EvidenceRecordFilters = {},
  options: {
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  } = {},
): EvidenceBundleSummary => {
  const paged = options.offset !== undefined || options.limit !== undefined;
  // optional-fact-default: a request default for paging, not an observed fact.
  const offset = options.offset ?? 0;
  const limit = options.limit ?? EVIDENCE_SUMMARY_SELECTION_LIMIT;
  const records: EvidenceBundleSummary["records"] = [];
  const retained = new Set(bundle.records.map(({ evidence_id: id }) => id));
  let matchingRecords = 0;
  let directLinks = 0;
  let missingDirectLinks = 0;
  for (const { evidence, native } of matchingEvidenceRecords(bundle, filters)) {
    for (const link of directLinksOf(evidence)) {
      directLinks += 1;
      if (!retained.has(link)) missingDirectLinks += 1;
    }
    const selected =
      !paged || (matchingRecords >= offset && records.length < limit);
    matchingRecords += 1;
    if (!selected) continue;
    records.push({
      evidence_id: evidence.evidence_id,
      subject: evidence.subject,
      provider: evidence.provider,
      operation: evidence.operation,
      confidence: evidence.confidence,
      authority: evidence.authority,
      analysis_profile_digest: evidence.analysis_profile?.digest ?? null,
      retention: "complete-record",
      limitation_count: evidence.limitations.length,
      native_dossier: native ?? nativeSummary(evidence),
    });
  }
  return {
    kind: "evidence-bundle-summary",
    filters: selectedFilters(filters),
    total_retained_records: bundle.records.length,
    matching_records: matchingRecords,
    unknown_revisions:
      "unknownRevisions" in bundle
        ? bundle.unknownRevisions
        : bundle.unknowns.length,
    direct_links: directLinks,
    missing_direct_links: missingDirectLinks,
    records,
    ...(paged
      ? {
          page: {
            offset,
            limit,
            next_offset:
              offset + records.length < matchingRecords
                ? offset + records.length
                : null,
          },
        }
      : {}),
  };
};

/** Default page size for complete record selection; each record may be large. */
export const EVIDENCE_RECORD_SELECTION_LIMIT = 8;

/** Labels every record selection as historical and as distinct from an importable bundle. */
const EVIDENCE_RECORD_SELECTION_LIMITATIONS = [
  "Selected records are retained historical observations; they do not establish current live provider or database state.",
  "A record selection is not an Evidence bundle: it omits manifests and residual unknowns and cannot be imported. Use export_evidence_bundle for a portable bundle.",
] as const;

/** Complete selected records with their retained identities and direct-link closure. */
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

/** Select one page of complete authenticated records without copying the rest of the ledger. */
export const selectEvidenceRecords = (
  bundle: Pick<EvidenceInspectionRecords, "records">,
  filters: EvidenceRecordFilters = {},
  page: {
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  } = {},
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

/** Select at most one record with ledger membership for its direct links. */
export const selectExactEvidenceRecord = (
  lookup: EvidenceRecordLookup,
  filters: EvidenceRecordFilters & { readonly evidence_id: string },
  page: {
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  },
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
  const end = offset + records.length;
  return {
    kind: "evidence-record-selection",
    filters: selectedFilters(filters),
    total_retained_records: total,
    matching_records: matching,
    offset,
    limit,
    next_offset: end < matching ? end : null,
    records,
    missing_evidence_links: uniqueSorted(missing),
    limitations: [...EVIDENCE_RECORD_SELECTION_LIMITATIONS],
  };
};

/** How far link inspection reads from the selected records. */
export const evidenceLinkTraversalSchema = z.enum([
  "direct",
  "retained-closure",
]);
/** Which target-matching links a page returns; counts precede this filter. */
export const evidenceLinkStatusFilterSchema = z.enum([
  "missing",
  "retained",
  "all",
]);

/** Default page size for link rows, which carry two identifiers each. */
export const EVIDENCE_LINK_INSPECTION_LIMIT = 64;

/** Bounds what link membership establishes, in every inspection. */
const EVIDENCE_LINK_INSPECTION_LIMITATIONS = [
  "Link status is membership in this session or bundle: missing means absent here, not nonexistent, and neither status describes analysis coverage or a record's meaning.",
] as const;

/** Direct links, or the retained closure, of selected records without their payloads. */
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

/** Read link membership without copying or parsing any record payload. */
export const inspectEvidenceLinks = (
  bundle: Pick<EvidenceInspectionRecords, "records">,
  filters: EvidenceRecordFilters = {},
  options: {
    readonly traversal?:
      | z.infer<typeof evidenceLinkTraversalSchema>
      | undefined;
    readonly linkStatus?:
      | z.infer<typeof evidenceLinkStatusFilterSchema>
      | undefined;
    readonly linkedEvidenceId?: string | undefined;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  } = {},
): EvidenceLinkInspection => {
  const traversal = options.traversal ?? "direct";
  const linkedEvidenceId = options.linkedEvidenceId;
  const linkStatus =
    options.linkStatus ?? (linkedEvidenceId === undefined ? "missing" : "all");
  // optional-fact-default: a request default for paging, not an observed fact.
  const offset = options.offset ?? 0;
  const limit = options.limit ?? EVIDENCE_LINK_INSPECTION_LIMIT;
  const retained = new Map(
    bundle.records.map((record) => [record.evidence_id, record]),
  );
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
  // Bundle order is canonical, so a page stays stable across requests.
  for (const evidence of bundle.records) {
    const id = evidence.evidence_id;
    if (!examined.has(id)) continue;
    for (const link of directLinksOf(evidence)) {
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
  const end = offset + rows.length;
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
    // Nothing selected, or a direct read, supports no claim about a closure.
    retained_closure:
      traversal === "direct" || examined.size === 0
        ? null
        : hasMissingLink
          ? "incomplete"
          : "complete",
    offset,
    limit,
    matching_links: matchingLinks,
    next_offset: end < matchingLinks ? end : null,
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
