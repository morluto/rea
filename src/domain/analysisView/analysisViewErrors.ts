import { err, type Result } from "../result.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
  type AnalysisInputIssue,
} from "../analysisErrorCore.js";
import { fixedAllowanceOptions } from "../fixedAllowanceRemediation.js";

export const INSPECT_ANALYSIS_VIEW_OPERATION = "inspect_analysis_view" as const;

export const ANALYSIS_VIEW_PAGE_BYTES = 1024 * 1024;

export const ANALYSIS_VIEW_PAGE_ALLOWANCE =
  "The 1,048,576-byte analysis-view page allowance";

export const ANALYSIS_VIEW_REFUSAL_PARENT_NOTE =
  "Only the requested view projection was refused; the completed parent Evidence record remains available.";

const ANALYSIS_VIEW_PAGE_NARROWING = `${ANALYSIS_VIEW_REFUSAL_PARENT_NOTE} For a pageable collection, select fewer fields or a smaller selection; if the error includes details.partial_observation, use that complete parent Evidence, or read or export the parent from its local bundle or retained MCP session. Reading the parent does not increase the page allowance.`;

const withParentNote = (narrowing: string): string =>
  narrowing.startsWith(ANALYSIS_VIEW_REFUSAL_PARENT_NOTE)
    ? narrowing
    : `${ANALYSIS_VIEW_REFUSAL_PARENT_NOTE} ${narrowing}`;

/** Recovery belongs to the view projection, not to the MCP transport. */
export const ANALYSIS_VIEW_PAGE_BUDGET_RECOVERY = fixedAllowanceOptions(
  ANALYSIS_VIEW_PAGE_ALLOWANCE,
  "bytes",
  {
    limit: ANALYSIS_VIEW_PAGE_BYTES,
    unit: "bytes",
    narrowing: ANALYSIS_VIEW_PAGE_NARROWING,
  },
);

/** Refuse an oversized page while retaining the view's selection and recovery. */
export const analysisViewPageTooLarge = (
  parentEvidenceId: string,
  reason: string,
  {
    narrowing = ANALYSIS_VIEW_PAGE_NARROWING,
    ...selection
  }: {
    readonly collection?: string;
    readonly facet?: string;
    readonly narrowing?: string;
  } = {},
): Result<never, AnalysisResourceConstraintError> =>
  err(
    new AnalysisResourceConstraintError(
      INSPECT_ANALYSIS_VIEW_OPERATION,
      "transport",
      reason,
      {
        parent_evidence_id: parentEvidenceId,
        limit_bytes: ANALYSIS_VIEW_PAGE_BYTES,
        ...selection,
      },
      fixedAllowanceOptions(ANALYSIS_VIEW_PAGE_ALLOWANCE, "bytes", {
        limit: ANALYSIS_VIEW_PAGE_BYTES,
        unit: "bytes",
        narrowing: withParentNote(narrowing),
      }),
    ),
  );

/** Construct a typed input failure for one selected-view constraint. */
export const analysisViewInputError = (
  issues: readonly AnalysisInputIssue[],
): AnalysisInputError =>
  new AnalysisInputError(INSPECT_ANALYSIS_VIEW_OPERATION, undefined, issues);

const invalidViewInput = (
  path: AnalysisInputIssue["path"],
  message: string,
): Result<never, AnalysisInputError> =>
  err(analysisViewInputError([{ path, reason: "invalid_value", message }]));

/** An invalid selection or field within the requested view. */
export const invalidAnalysisView = (
  message: string,
  ...fields: string[]
): Result<never, AnalysisInputError> =>
  invalidViewInput(["view", ...fields], message);

/** The parent Evidence comes from an operation the view cannot summarize. */
export const invalidAnalysisViewOperation = (
  message: string,
): Result<never, AnalysisInputError> =>
  invalidViewInput(["source", "operation"], message);

/** The parent Evidence subject does not identify the artifact required by the view. */
export const invalidAnalysisViewSubject = (
  message: string,
): Result<never, AnalysisInputError> =>
  invalidViewInput(["source", "subject"], message);
