import {
  artifactComparisonResultSchema,
  type ArtifactComparisonResult,
} from "./artifactComparison.js";
import type { ComparisonEvidenceOperation } from "./comparisonEvidenceIdentity.js";
import type { Evidence } from "./evidence.js";
import { EvidenceIntegrityError } from "./evidenceErrors.js";
import { readEvidenceResult } from "./evidenceValidation.js";
import { functionComparisonFindingLinks } from "./functionComparisonResults.js";
import {
  functionComparisonResultSchema,
  sameMaskingCounts,
  type FunctionComparisonResult,
} from "./functionComparisonSchemas.js";
import {
  processCaptureComparisonSchema,
  type ProcessCaptureComparison,
} from "./process/processComparison.js";
import {
  webScreenshotDiffSchema,
  type WebScreenshotDiff,
} from "./webScreenshot.js";
import { err, ok, type Result } from "./result.js";
import { comparisonSourceEvidenceSides } from "./comparisonSourceEvidence.js";
import { MAX_NODE_TIMER_DELAY_MS } from "./analysisResourceLimits.js";

type ComparisonResults = {
  readonly compare_artifacts: ArtifactComparisonResult;
  readonly compare_functions: FunctionComparisonResult;
  readonly compare_process_captures: ProcessCaptureComparison;
  readonly compare_web_screenshots: WebScreenshotDiff;
};

export type ParsedComparisonEvidence<
  Operation extends ComparisonEvidenceOperation = ComparisonEvidenceOperation,
> = {
  [Kind in Operation]: {
    readonly operation: Kind;
    readonly evidence: Evidence;
    readonly result: ComparisonResults[Kind];
  };
}[Operation];

export function readComparisonResult<
  Operation extends ComparisonEvidenceOperation,
>(
  evidence: Evidence,
  operation: Operation,
): Result<ParsedComparisonEvidence<Operation>, EvidenceIntegrityError>;
export function readComparisonResult(
  evidence: Evidence,
  operation: ComparisonEvidenceOperation,
): Result<ParsedComparisonEvidence, EvidenceIntegrityError> {
  if (operation === "compare_process_captures") {
    const parsed = readEvidenceResult(processCaptureComparisonSchema, evidence);
    if (!parsed.ok) return parsed;
    return ok({ operation, evidence, result: parsed.value });
  }
  if (operation === "compare_functions") {
    const parsed = readEvidenceResult(functionComparisonResultSchema, evidence);
    if (!parsed.ok) return parsed;
    const optIn = validateNormalizedViewOptIn(evidence, parsed.value);
    if (!optIn.ok) return optIn;
    const self = validateSelfComparison(evidence, parsed.value);
    if (!self.ok) return self;
    const links = validateFindingLinks(
      evidence,
      functionComparisonFindingLinks(parsed.value),
    );
    if (!links.ok) return links;
    const sources = validateNormalizedViewSources(evidence, parsed.value);
    if (!sources.ok) return sources;
    return ok({ operation, evidence, result: parsed.value });
  }
  if (operation === "compare_web_screenshots") {
    const parsed = readEvidenceResult(webScreenshotDiffSchema, evidence);
    if (!parsed.ok) return parsed;
    return ok({ operation, evidence, result: parsed.value });
  }
  const parsed = readEvidenceResult(artifactComparisonResultSchema, evidence);
  if (!parsed.ok) return parsed;
  const links = validateFindingLinks(evidence, [
    ...parsed.value.changes.flatMap(({ evidence_links }) => evidence_links),
    // optional-fact-default: only retained IDs are links to validate.
    ...(parsed.value.integrity_mismatch_evidence_ids ?? []),
  ]);
  if (!links.ok) return links;
  return ok({ operation, evidence, result: parsed.value });
}

const RECORDED_VIEW_CONTROLS = [
  {
    parameter: "max_named_symbol_code_units",
    maximum: Number.MAX_SAFE_INTEGER,
  },
  { parameter: "max_normalized_diff_edits", maximum: Number.MAX_SAFE_INTEGER },
  { parameter: "normalized_diff_timeout_ms", maximum: MAX_NODE_TIMER_DELAY_MS },
] as const;

const validateNormalizedViewOptIn = (
  evidence: Evidence,
  result: FunctionComparisonResult,
): Result<void, EvidenceIntegrityError> => {
  const selection = evidence.parameters["include_normalized_views"];
  if (selection !== undefined && typeof selection !== "boolean")
    return err(
      new EvidenceIntegrityError(
        "Function comparison include_normalized_views selection is not a boolean",
        { constraint: "include_normalized_views" },
      ),
    );
  for (const { parameter, maximum } of RECORDED_VIEW_CONTROLS) {
    const value = evidence.parameters[parameter];
    if (
      value !== undefined &&
      (selection !== true ||
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > maximum)
    )
      return err(
        new EvidenceIntegrityError(
          `Function comparison ${parameter} is not an integer from 1 to ${String(maximum)} recorded with include_normalized_views`,
          { constraint: parameter },
        ),
      );
  }
  return (selection === true) === (result.normalized_views !== undefined)
    ? ok(undefined)
    : err(
        new EvidenceIntegrityError(
          "Function comparison normalized views disagree with the recorded include_normalized_views selection",
        ),
      );
};

type NormalizedView = NonNullable<
  FunctionComparisonResult["normalized_views"]
>["views"][number];

const sameProjectedFacts = (view: NormalizedView): boolean =>
  view.left_digest === view.right_digest &&
  view.left_count === view.right_count &&
  (view.masking === null ||
    sameMaskingCounts(view.masking.left, view.masking.right));

const validateSelfComparison = (
  evidence: Evidence,
  result: FunctionComparisonResult,
): Result<void, EvidenceIntegrityError> => {
  const recordedSame = result.function_match.method === "same-evidence";
  let sides: ReturnType<typeof comparisonSourceEvidenceSides>;
  try {
    sides = comparisonSourceEvidenceSides(evidence);
  } catch (cause) {
    if (!(cause instanceof EvidenceIntegrityError)) throw cause;
    return recordedSame ? err(cause) : ok(undefined);
  }
  const { left, right } = sides;
  const sourceId =
    left.length === 1 && right.length === 1 && left[0] === right[0]
      ? left[0]
      : undefined;
  if (!recordedSame && sourceId === undefined) return ok(undefined);
  // optional-fact-default: the opt-in check admits absent views only when none were requested.
  const views = result.normalized_views?.views ?? [];
  const conclusions = [...result.dimensions, ...views];
  const sameSource =
    sourceId !== undefined &&
    evidence.evidence_links.includes(sourceId) &&
    conclusions.every(({ evidence_links }) =>
      evidence_links.every((id) => id === sourceId),
    );
  const impossibleChange =
    result.left_subject_sha256 !== result.right_subject_sha256 ||
    conclusions.some(
      (dimension) =>
        dimension.status === "changed" ||
        (dimension.status === "unchanged" &&
          dimension.left_digest !== dimension.right_digest),
    ) ||
    views.some((view) => !sameProjectedFacts(view));
  return !sameSource || impossibleChange
    ? err(
        new EvidenceIntegrityError(
          "Same-Evidence function comparison must cite the same source on both sides",
          { constraint: "one-source-is-unchanged" },
        ),
      )
    : ok(undefined);
};

const validateNormalizedViewSources = (
  evidence: Evidence,
  result: FunctionComparisonResult,
): Result<void, EvidenceIntegrityError> => {
  // optional-fact-default: the opt-in check admits absent views only when none were requested.
  const views = result.normalized_views?.views ?? [];
  if (views.length === 0) return ok(undefined);
  try {
    const { left, right } = comparisonSourceEvidenceSides(evidence);
    const sources = [...left, ...right];
    return views.every(({ evidence_links }) =>
      sources.every((source) => evidence_links.includes(source)),
    )
      ? ok(undefined)
      : err(
          new EvidenceIntegrityError(
            "Function comparison normalized views must cite every selected source Evidence record",
          ),
        );
  } catch (cause) {
    if (cause instanceof EvidenceIntegrityError) return err(cause);
    throw cause;
  }
};

const validateFindingLinks = (
  evidence: Evidence,
  nestedLinks: readonly string[],
): Result<void, EvidenceIntegrityError> => {
  const closure = new Set(evidence.evidence_links);
  return nestedLinks.some((id) => !closure.has(id))
    ? err(
        new EvidenceIntegrityError(
          "Comparison finding cites Evidence outside its top-level closure",
        ),
      )
    : ok(undefined);
};
