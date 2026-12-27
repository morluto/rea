import {
  compactEvidencePageSteps,
  type EvidenceInspectionPage,
} from "../../domain/compactEvidencePage.js";
import type { EvidenceBundle } from "../../domain/evidenceBundle.js";
import {
  AnalysisInputError,
  cancelledBy,
  type AnalysisCancelledError,
} from "../../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  inspectEvidenceLinkSteps,
  selectEvidenceRecordSteps,
  type EvidenceRecordLookup,
  summarizeEvidenceBundleSteps,
  type EvidenceBundleSummary,
  type EvidenceLinkInspection,
  type EvidenceRecordFilters,
  type EvidenceRecordSelection,
} from "../../domain/evidenceRecordSummary.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import type { InvestigationRecordPort } from "./InvestigationRecordPort.js";

type InspectionDetail = "complete" | "summary" | "records" | "links";

const DELIVERY_FIELDS = [
  ["compact", ["summary", "records", "links"]],
  ["offset", ["summary", "records", "links"]],
  ["limit", ["summary", "records", "links"]],
  ["traversal", ["links"]],
  ["linked_evidence_id", ["links"]],
  ["link_status", ["links"]],
] as const;

const inspect = async <Inspection>(
  steps: Generator<void, Inspection>,
  signal: AbortSignal | undefined,
): Promise<Result<Inspection, AnalysisCancelledError>> => {
  try {
    while (signal === undefined || !signal.aborted) {
      const step = steps.next();
      if (step.done) return ok(step.value);
      if (signal !== undefined) await dispatchQueuedInterrupts();
    }
    return err(cancelledBy("get_evidence_bundle", signal));
  } finally {
    steps.return(undefined as never);
  }
};

export const inspectEvidenceBundle = async (
  source:
    | EvidenceBundle
    | (EvidenceRecordLookup &
        Pick<InvestigationRecordPort, "snapshotEvidenceBundle">),
  options: {
    readonly detail: InspectionDetail;
    readonly compact?: boolean | undefined;
    readonly filters?: EvidenceRecordFilters | undefined;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
    readonly traversal?: "direct" | "retained-closure" | undefined;
    readonly linked_evidence_id?: string | undefined;
    readonly link_status?: "missing" | "retained" | "all" | undefined;
  },
  signal?: AbortSignal,
): Promise<
  Result<
    EvidenceBundle | EvidenceInspectionPage,
    AnalysisInputError | AnalysisCancelledError
  >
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
  if (options.detail === "complete") {
    if (signal?.aborted) return err(cancelledBy("get_evidence_bundle", signal));
    return "snapshotEvidenceBundle" in source
      ? source.snapshotEvidenceBundle("get_evidence_bundle", signal)
      : ok(source);
  }
  const cooperative = signal !== undefined;
  const page = await inspect<
    EvidenceBundleSummary | EvidenceLinkInspection | EvidenceRecordSelection
  >(
    options.detail === "records"
      ? selectEvidenceRecordSteps(source, options.filters, options, cooperative)
      : options.detail === "summary"
        ? summarizeEvidenceBundleSteps(
            source,
            options.filters,
            options,
            cooperative,
          )
        : inspectEvidenceLinkSteps(
            source,
            options.filters,
            {
              traversal: options.traversal,
              linkedEvidenceId: options.linked_evidence_id,
              linkStatus: options.link_status,
              offset: options.offset,
              limit: options.limit,
            },
            cooperative,
          ),
    signal,
  );
  if (!page.ok || options.compact !== true) return page;
  return inspect(compactEvidencePageSteps(page.value), signal);
};
