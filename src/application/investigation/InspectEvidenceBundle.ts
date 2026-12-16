import type { EvidenceBundle } from "../../domain/evidenceBundle.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  inspectEvidenceLinks,
  selectEvidenceRecords,
  type EvidenceRecordLookup,
  summarizeEvidenceBundle,
  type EvidenceBundleSummary,
  type EvidenceLinkInspection,
  type EvidenceRecordFilters,
  type EvidenceRecordSelection,
} from "../../domain/evidenceRecordSummary.js";

type InspectionDetail = "complete" | "summary" | "records" | "links";

const DELIVERY_FIELDS = [
  ["offset", ["summary", "records", "links"]],
  ["limit", ["summary", "records", "links"]],
  ["traversal", ["links"]],
  ["linked_evidence_id", ["links"]],
  ["link_status", ["links"]],
] as const;

export const inspectEvidenceBundle = (
  source:
    | EvidenceBundle
    | (EvidenceRecordLookup & {
        immutableEvidenceBundle(): EvidenceBundle;
      }),
  options: {
    readonly detail: InspectionDetail;
    readonly filters?: EvidenceRecordFilters | undefined;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
    readonly traversal?: "direct" | "retained-closure" | undefined;
    readonly linked_evidence_id?: string | undefined;
    readonly link_status?: "missing" | "retained" | "all" | undefined;
  },
): Result<
  | EvidenceBundle
  | EvidenceBundleSummary
  | EvidenceRecordSelection
  | EvidenceLinkInspection,
  AnalysisInputError
> => {
  if (options.detail === "complete" && options.filters !== undefined)
    return err(
      new AnalysisInputError("get_evidence_bundle", undefined, [
        {
          path: ["filters"],
          reason: "invalid_value",
          message:
            "Record filters require detail: summary, records or links; complete returns the canonical bundle.",
          expected: "detail: summary, records or links",
        },
      ]),
    );
  const misplaced = DELIVERY_FIELDS.filter(
    ([field, details]) =>
      options[field] !== undefined &&
      !(details as readonly InspectionDetail[]).includes(options.detail),
  );
  if (misplaced.length > 0)
    return err(
      new AnalysisInputError(
        "get_evidence_bundle",
        undefined,
        misplaced.map(([field, details]) => {
          const expected = details
            .map((detail) => `detail: ${detail}`)
            .join(" or ");
          return {
            path: [field],
            reason: "invalid_value" as const,
            message: `${field} requires ${expected}.`,
            expected,
          };
        }),
      ),
    );
  if (options.detail === "complete")
    return ok(
      "immutableEvidenceBundle" in source
        ? source.immutableEvidenceBundle()
        : source,
    );
  if (options.detail === "summary")
    return ok(summarizeEvidenceBundle(source, options.filters, options));
  if (options.detail === "records")
    return ok(selectEvidenceRecords(source, options.filters, options));
  const bundle =
    "evidenceInspectionRecords" in source
      ? source.evidenceInspectionRecords()
      : source;
  return ok(
    inspectEvidenceLinks(bundle, options.filters, {
      traversal: options.traversal,
      linkedEvidenceId: options.linked_evidence_id,
      linkStatus: options.link_status,
      offset: options.offset,
      limit: options.limit,
    }),
  );
};
