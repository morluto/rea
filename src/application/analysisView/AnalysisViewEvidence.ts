import { unknownTarget } from "../../domain/targetIdentity.js";
import { isNativeObservationOperation } from "../../domain/native/nativeOperations.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../../domain/analysisView/analysisViewErrors.js";
import { ANALYSIS_VIEW_PROVIDER } from "../../domain/investigationProviders.js";
import type { EvidenceLookup } from "../EvidenceInputResolver.js";
import {
  resolveEvidenceInput,
  resolveSummaryParent,
} from "../EvidenceInputResolver.js";
import { isRetainedViewOperation } from "../../domain/analysisView/retainedViewOperations.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { analysisInputErrorFromIssues } from "../../domain/inputIssueProjection.js";
import { validateAnalysisViewSubject } from "../../domain/analysisView/analysisViewParent.js";
import {
  safeParseEvidence,
  unsupportedEvidenceFormatError,
} from "../../domain/evidenceValidation.js";
import { isUnsupportedEvidenceFormat } from "../../domain/evidenceFormat.js";
import {
  createEvidence,
  evidenceEnvelopeForAdmission,
  evidenceLocalTarget,
  evidenceSubjectDisplay,
  evidenceSubjectInput,
  evidenceSubjectTarget,
  rebindEvidenceToTargetPath,
  type Evidence,
  type EvidenceSubjectTarget,
} from "../../domain/evidence.js";
import type {
  AnalysisViewRequest,
  InspectAnalysisViewInput,
} from "../../domain/analysisView/analysisViewRequest.js";
import type { AnalysisViewParent } from "../../domain/analysisView/analysisViewParent.js";
import type { UnsignedAnalysisView } from "../../domain/analysisView/analysisViewResult.js";
import {
  freezeOwnedJsonTreeSnapshot,
  immutableJsonSnapshotMember,
  isImmutableJsonSnapshot,
} from "../../domain/immutableJson.js";
import { err, ok, type Result } from "../../domain/result.js";
import { currentAgentResultBudget } from "../../domain/agentResultBudget.js";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../../domain/analysisResourceLimits.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { viewPageBytesWithDigest } from "../../domain/analysisView/analysisViewPageBudget.js";
import { jsonStringByteLength } from "../../domain/jsonStringByteLength.js";
import type { AnalysisViewProjection } from "../../domain/analysisView/analysisViewProjection.js";

export interface ReadyAnalysisViewInput {
  readonly source: Exclude<
    InspectAnalysisViewInput["source"],
    { kind: "evidence-file" }
  >;
  readonly view: AnalysisViewRequest;
}

export const viewBudgetBytes = (agentBudgetSeed: string | undefined): number =>
  currentAgentResultBudget(agentBudgetSeed)?.bytes ??
  DEFAULT_AGENT_RESULT_BUDGET_BYTES;

export const projectPreparedView = (
  input: ReadyAnalysisViewInput,
  lookup: EvidenceLookup | undefined,
  budgetBytes: number,
  projection: AnalysisViewProjection,
): Result<Evidence, AnalysisError> => {
  const resolved = resolveAnalysisViewSource(input, lookup, projection);
  if (!resolved.ok) return resolved;
  return projectResolvedAnalysisView(input, projection, resolved.value, {
    budgetBytes,
  });
};

export const projectResolvedAnalysisView = (
  input: ReadyAnalysisViewInput,
  projection: AnalysisViewProjection,
  parent: Evidence,
  {
    budgetBytes,
    selectedTarget,
    formatRecordPage,
  }: {
    readonly budgetBytes: number;
    readonly selectedTarget?: EvidenceSubjectTarget | undefined;
    readonly formatRecordPage?: AnalysisViewParent["formatRecordPage"];
  },
): Result<Evidence, AnalysisError> => {
  const presentation =
    selectedTarget === undefined
      ? parent
      : rebindEvidenceToTargetPath(parent, selectedTarget);
  const viewParent = {
    ...analysisViewParentOf(parent, presentation),
    ...(formatRecordPage === undefined ? {} : { formatRecordPage }),
  };
  const autoPage =
    input.view.kind === "evidence-json" && input.view.limit === undefined;
  let pageBytes = budgetBytes;
  for (;;) {
    const projected = projection.project(viewParent, pageBytes);
    if (!projected.ok) return projected;
    const page = projected.value;
    const identity = validateAnalysisViewSubject(
      parent.subject,
      page.artifact?.sha256,
    );
    if (!identity.ok) return identity;
    if (autoPage && page.kind === "evidence-json" && pageBytes !== 1) {
      const envelope = evidenceEnvelopeForAdmission(
        ...analysisViewEvidenceInput(input, presentation, {
          ...page,
          text: "",
        }),
      );
      const textBudget =
        budgetBytes -
        viewPageBytesWithDigest(
          envelope as unknown as JsonValue,
          Number.POSITIVE_INFINITY,
        );
      if (jsonStringByteLength(page.text, textBudget + 2) - 2 > textBudget) {
        pageBytes = Math.max(1, Math.min(pageBytes - 1, textBudget));
        continue;
      }
    }
    return ok(
      createEvidence(
        ...analysisViewEvidenceInput(
          input,
          presentation,
          projection.seal(page),
        ),
        { immutable: true },
      ),
    );
  }
};

export const analysisViewParentOf = (
  parent: Evidence,
  presentation: Evidence = parent,
): AnalysisViewParent => ({
  evidenceId: parent.evidence_id,
  operation: parent.operation,
  predicateType: parent.predicate_type,
  provider: parent.provider,
  analysisProfile: parent.analysis_profile,
  authority: parent.authority,
  environment: parent.environment,
  rawResult: parent.raw_result,
  normalizedResult:
    immutableJsonSnapshotMember(parent, "normalized_result") ??
    parent.normalized_result,
  sealedResult: isImmutableJsonSnapshot(parent),
  subject: presentation.subject,
  limitations: parent.limitations,
  parameters: parent.parameters,
  artifact: viewArtifact(presentation),
  evidence: parent,
});

export const projectEvidenceSummary = (
  evidence: Evidence,
  projection: AnalysisViewProjection,
): Result<Evidence, AnalysisError> => {
  const view = { kind: "summary" } as const;
  const source = {
    kind: "retained-evidence" as const,
    evidence_id: evidence.evidence_id,
  };
  return projectResolvedAnalysisView({ source, view }, projection, evidence, {
    budgetBytes: viewBudgetBytes(undefined),
    selectedTarget: evidenceSubjectTarget(evidence.subject),
  });
};

export const resolveAnalysisViewSource = (
  { source, view }: ReadyAnalysisViewInput,
  lookup: EvidenceLookup | undefined,
  projection: Pick<AnalysisViewProjection, "admitInlineEvidence">,
): Result<Evidence, AnalysisError> => {
  const selected = selectAnalysisViewSource(source, lookup, projection);
  if (!selected.ok || view.kind === "evidence-json") return selected;
  const parent = resolveSummaryParent(
    selected.value,
    isRetainedViewOperation,
    lookup,
  );
  if (!parent.ok) parent.error.retainDiagnostics({ input_path: ["source"] });
  return parent;
};

const selectAnalysisViewSource = (
  source: ReadyAnalysisViewInput["source"],
  lookup: EvidenceLookup | undefined,
  projection: Pick<AnalysisViewProjection, "admitInlineEvidence">,
): Result<Evidence, AnalysisError> => {
  if (source.kind === "retained-evidence")
    return resolveEvidenceInput(source, lookup);
  const admitted = projection.admitInlineEvidence(source.evidence);
  if (!admitted.ok) return admitted;
  return authenticateEvidence(source.evidence, ["source", "evidence"], {
    source,
  });
};

const authenticateEvidence = (
  value: unknown,
  path: readonly (string | number)[],
  input: unknown,
): Result<Evidence, AnalysisError> => {
  const parsed = safeParseEvidence(value);
  if (parsed.ok) return parsed;
  const cause = parsed.error;
  if (isUnsupportedEvidenceFormat(cause))
    return err(unsupportedEvidenceFormatError(cause));
  return err(
    analysisInputErrorFromIssues(
      INSPECT_ANALYSIS_VIEW_OPERATION,
      cause.issues.map((issue) => ({
        ...issue,
        path: [...path, ...issue.path],
      })),
      input,
      { cause },
    ),
  );
};

const viewConfidence = (parent: Evidence, result: UnsignedAnalysisView) =>
  parent.confidence === "inferred" ||
  result.kind === "environment-state" ||
  result.kind === "environment-coverage" ||
  ((result.kind === "api-surface" || result.kind === "environment-manifest") &&
    result.templated_groups > 0)
    ? "inferred"
    : "derived";

const viewSubject = (parent: Evidence, result: UnsignedAnalysisView) => {
  if (parent.subject.identity.kind === "unknown")
    return unknownTarget("derived-from-linked-evidence");
  const subject = evidenceSubjectInput(parent.subject);
  const compactNativeUi =
    result.kind === "native-ui-scenario" ||
    (result.kind === "summary" &&
      result.parent_operation === "capture_native_ui_scenario");
  return compactNativeUi && "path" in subject
    ? { ...subject, path: "", name: "artifact" }
    : subject;
};

const analysisViewEvidenceInput = (
  input: ReadyAnalysisViewInput,
  parent: Evidence,
  result: UnsignedAnalysisView,
) => {
  const nativeFunctionView =
    result.kind === "native" ||
    (result.kind === "summary" &&
      result.parent_operation === "analyze_function")
      ? result
      : undefined;
  const nativeObservationView =
    result.kind === "native-observation" ||
    result.kind === "native-context" ||
    result.kind === "native-instruction-references" ||
    (result.kind === "summary" &&
      isNativeObservationOperation(result.parent_operation));
  return [
    viewSubject(parent, result),
    ANALYSIS_VIEW_PROVIDER,
    {
      predicateType: "rea.analysis-view",
      operation: INSPECT_ANALYSIS_VIEW_OPERATION,
      parameters: {
        parent_evidence_id: parent.evidence_id,
        view: input.view,
      },
      result:
        result.kind === "byte-entropy"
          ? freezeOwnedJsonTreeSnapshot(result)
          : result,
      rawResult: null,
      confidence: viewConfidence(parent, result),
      authority: parent.authority,
      environment: parent.environment,
      limitations: result.limitations,
      ...((nativeFunctionView !== undefined || nativeObservationView) &&
      parent.relationship_coverage !== null
        ? { relationshipCoverage: parent.relationship_coverage }
        : {}),
      locations: [
        ...(result.artifact != null && result.artifact.path.length > 0
          ? [{ kind: "artifact-path" as const, path: result.artifact.path }]
          : []),
        ...(parent.operation === "procedure_pseudo_code"
          ? parent.locations.filter(
              (location) =>
                location.kind !== "artifact-path" ||
                location.path !== result.artifact?.path,
            )
          : []),
        ...(nativeFunctionView !== undefined &&
        nativeFunctionView.procedure_address !== null &&
        nativeFunctionView.procedure_address.length > 0
          ? [
              {
                kind: "address" as const,
                address: nativeFunctionView.procedure_address,
              },
            ]
          : []),
      ],
      evidenceLinks: [parent.evidence_id],
    },
  ] as const;
};

const viewArtifact = (
  evidence: Evidence,
): { readonly path: string; readonly sha256: string } | null => {
  const target = evidenceLocalTarget(evidence);
  const display = evidenceSubjectDisplay(evidence);
  return target === undefined || display === undefined
    ? null
    : { path: display.local_path, sha256: target.sha256 };
};
