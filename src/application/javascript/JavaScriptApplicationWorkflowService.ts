import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  resolveEvidenceRequest,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import {
  compareApplicationVersionsRequestSchema,
  compareJavaScriptExportShapesRequestSchema,
  compareSourceToBundleRequestSchema,
  traceApplicationFeatureRequestSchema,
} from "../../contracts/javascript/applicationWorkflowInputContracts.js";
import type { EvidenceWorkflowExecution } from "../investigation/EvidenceWorkflowExecution.js";
import type { ArtifactResourceScope } from "../../resources/index.js";

import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  cancelledBy,
  isAborted,
} from "../../domain/analysisErrorCore.js";
import { analysisInputErrorFromIssues } from "../../domain/inputIssueProjection.js";
import { compareJavaScriptApplicationVersions } from "../../domain/javascript/javascriptApplicationVersionComparison.js";
import {
  applicationVersionIdentitiesSchema,
  type ApplicationVersionComparisonResult,
} from "../../domain/javascript/javascriptApplicationVersionComparisonSchemas.js";
import { compareJavaScriptExportShapes } from "../../domain/javascript/javascriptExportShapeComparison.js";
import {
  javaScriptExportShapeIdentitiesSchema,
  type JavaScriptExportShapeComparisonResult,
} from "../../domain/javascript/javascriptExportShapeComparisonSchemas.js";
import { traceApplicationFeature } from "../../domain/javascript/javascriptFeatureTrace.js";
import {
  applicationTraceIdentitiesSchema,
  type ApplicationFeatureTraceResult,
} from "../../domain/javascript/javascriptFeatureTraceSchemas.js";
import { err, ok, type Result } from "../../domain/result.js";
import { compareSourceToBundleSteps } from "../../domain/javascript/sourceToBundleComparison.js";
import type { SourceToBundleComparisonResult } from "../../domain/javascript/sourceToBundleComparisonSchemas.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import { runAnalysisSteps } from "./JavaScriptAnalysisScheduler.js";
import {
  applicationGraphEvidenceInputError,
  applicationGraphSubjectTarget,
  applicationGraphSummaryProducers,
  readApplicationGraph,
  parseNativeApplicationEvidence,
  type ApplicationGraphEvidenceSource,
} from "./JavaScriptApplicationEvidenceGraph.js";
import {
  createApplicationFeatureTraceEvidence,
  createApplicationVersionComparisonEvidence,
  createJavaScriptExportShapeComparisonEvidence,
  createSourceToBundleComparisonEvidence,
} from "./JavaScriptApplicationWorkflowEvidence.js";

export interface ApplicationWorkflowExecution<
  Projection,
> extends EvidenceWorkflowExecution {
  readonly result: Projection;
}

const comparisonSource = ({
  evidence,
  rootArtifactSha256,
  graph,
}: ApplicationGraphEvidenceSource) => ({
  evidenceId: evidence.evidence_id,
  rootArtifactSha256,
  graph,
});

const parseApplicationGraphPair = (
  operation: string,
  input: { readonly left: unknown; readonly right: unknown },
): Result<
  {
    readonly left: ApplicationGraphEvidenceSource;
    readonly right: ApplicationGraphEvidenceSource;
  },
  AnalysisError
> => {
  const left = readApplicationGraph(operation, input.left, "left");
  if (!left.ok) return left;
  const right = readApplicationGraph(operation, input.right, "right");
  if (!right.ok) return right;
  return ok({
    left: left.value,
    right: right.value,
  });
};

export const traceApplicationFeatureEvidence = (
  rawInput: unknown,
  lookup?: EvidenceLookup,
  options: Pick<ExecutionOptions, "signal"> = {},
): Result<
  ApplicationWorkflowExecution<ApplicationFeatureTraceResult>,
  AnalysisError
> => {
  const operation = "trace_application_feature";
  const request = resolveEvidenceRequest(
    operation,
    rawInput,
    traceApplicationFeatureRequestSchema,
    lookup,
    { ...options, completeProducers: applicationGraphSummaryProducers },
  );
  if (!request.ok) return request;
  const input = request.value.input;
  const sourceResult = readApplicationGraph(operation, input.application);
  if (!sourceResult.ok) return sourceResult;
  const nativeResult = parseNativeApplicationEvidence(
    input.native_observations,
    ["native_observations"],
  );
  if (!nativeResult.ok)
    return err(
      applicationGraphEvidenceInputError(operation, nativeResult.error),
    );
  const source = sourceResult.value;
  const nativeEvidence = nativeResult.value;
  const identities = applicationTraceIdentitiesSchema.safeParse({
    native_observations: nativeEvidence,
  });
  if (!identities.success)
    return err(
      analysisInputErrorFromIssues(operation, identities.error.issues, input),
    );
  const result = traceApplicationFeature({
    sourceEvidenceId: source.evidence.evidence_id,
    graph: source.graph,
    semanticGraph: source.semanticGraph,
    ...(input.semantic_page === undefined
      ? {}
      : { semanticPage: input.semantic_page }),
    nativeEvidence,
    seed: input.seed,
    direction: input.direction,
  });
  const evidence = createApplicationFeatureTraceEvidence(
    applicationGraphSubjectTarget(source),
    {
      application_evidence_id: source.evidence.evidence_id,
      native_evidence_ids: nativeEvidence.map(({ evidence_id: id }) => id),
      seed: input.seed,
      direction: input.direction,
      ...(input.semantic_page === undefined
        ? {}
        : { semantic_page: input.semantic_page }),
    },
    result,
  );
  return ok({
    evidence,
    result,
    sources: [source.evidence, ...nativeEvidence],
  });
};

export const compareApplicationVersionsEvidence = (
  rawInput: unknown,
  lookup?: EvidenceLookup,
  options: Pick<ExecutionOptions, "signal"> = {},
): Result<
  ApplicationWorkflowExecution<ApplicationVersionComparisonResult>,
  AnalysisError
> => {
  const operation = "compare_application_versions";
  const request = resolveEvidenceRequest(
    operation,
    rawInput,
    compareApplicationVersionsRequestSchema,
    lookup,
    { ...options, completeProducers: applicationGraphSummaryProducers },
  );
  if (!request.ok) return request;
  const input = request.value.input;
  const pair = parseApplicationGraphPair(operation, input);
  if (!pair.ok) return pair;
  const { left, right } = pair.value;
  const leftNativeResult = parseNativeApplicationEvidence(
    input.left_native_observations,
    ["left_native_observations"],
  );
  if (!leftNativeResult.ok)
    return err(
      applicationGraphEvidenceInputError(operation, leftNativeResult.error),
    );
  const rightNativeResult = parseNativeApplicationEvidence(
    input.right_native_observations,
    ["right_native_observations"],
  );
  if (!rightNativeResult.ok)
    return err(
      applicationGraphEvidenceInputError(operation, rightNativeResult.error),
    );
  const leftNative = leftNativeResult.value;
  const rightNative = rightNativeResult.value;
  const identities = applicationVersionIdentitiesSchema.safeParse({
    left: left.evidence,
    right: right.evidence,
    left_native_observations: leftNative,
    right_native_observations: rightNative,
  });
  if (!identities.success)
    return err(
      analysisInputErrorFromIssues(operation, identities.error.issues, input),
    );
  const result = compareJavaScriptApplicationVersions({
    left: comparisonSource(left),
    right: comparisonSource(right),
    leftNativeEvidence: leftNative,
    rightNativeEvidence: rightNative,
  });
  const evidence = createApplicationVersionComparisonEvidence(
    {
      left_evidence_id: left.evidence.evidence_id,
      right_evidence_id: right.evidence.evidence_id,
      left_native_evidence_ids: leftNative.map(({ evidence_id: id }) => id),
      right_native_evidence_ids: rightNative.map(({ evidence_id: id }) => id),
    },
    result,
  );
  return ok({
    evidence,
    result,
    sources: [left.evidence, right.evidence, ...leftNative, ...rightNative],
  });
};

export const executeSourceToBundleComparison = async (
  rawInput: unknown,
  lookup: EvidenceLookup | undefined,
  resources: ArtifactResourceScope,
  options: Pick<ExecutionOptions, "signal"> & {
    readonly requestedReferencePath?: string;
  } = {},
): Promise<
  Result<
    ApplicationWorkflowExecution<SourceToBundleComparisonResult>,
    AnalysisError
  >
> => {
  const operation = "compare_source_to_bundle";
  const { signal } = options;
  const selected = resolveEvidenceRequest(
    operation,
    rawInput,
    compareSourceToBundleRequestSchema,
    lookup,
    { ...options, completeProducers: applicationGraphSummaryProducers },
  );
  if (!selected.ok) return selected;
  const { resolveSourceToBundleReference } =
    await import("./SourceToBundleReference.js");
  const reference = await resolveSourceToBundleReference(
    selected.value.input.reference,
    signal,
    resources,
    options.requestedReferencePath,
  );
  if (!reference.ok) return reference;
  if (signal !== undefined && !signal.aborted) await dispatchQueuedInterrupts();
  if (isAborted(signal)) return err(cancelledBy(operation, signal));
  const applicationResult = readApplicationGraph(
    operation,
    selected.value.input.application,
  );
  if (!applicationResult.ok) return applicationResult;
  const application = applicationResult.value;
  let result: SourceToBundleComparisonResult;
  try {
    result = await runAnalysisSteps(
      compareSourceToBundleSteps({
        reference: reference.value.reference,
        application: comparisonSource(application),
      }),
      () => {
        if (isAborted(signal)) throw cancelledBy(operation, signal);
      },
    );
  } catch (cause) {
    if (cause instanceof AnalysisCancelledError) return err(cause);
    throw cause;
  }
  if (isAborted(signal)) return err(cancelledBy(operation, signal));
  const evidence = createSourceToBundleComparisonEvidence(
    {
      reference_root_sha256: reference.value.reference.root_sha256,
      application_evidence_id: application.evidence.evidence_id,
      ...(reference.value.reference_source === undefined
        ? {}
        : { reference_source: reference.value.reference_source }),
    },
    result,
  );
  return ok({ evidence, result, sources: [application.evidence] });
};

/**
 * Authenticate both graphs and compare one exact export return shape.
 * @public
 */
export const compareJavaScriptExportShapesEvidence = (
  rawInput: unknown,
  lookup?: EvidenceLookup,
  options: Pick<ExecutionOptions, "signal"> = {},
): Result<
  ApplicationWorkflowExecution<JavaScriptExportShapeComparisonResult>,
  AnalysisError
> => {
  const operation = "compare_javascript_export_shapes";
  const request = resolveEvidenceRequest(
    operation,
    rawInput,
    compareJavaScriptExportShapesRequestSchema,
    lookup,
    { ...options, completeProducers: applicationGraphSummaryProducers },
  );
  if (!request.ok) return request;
  const input = request.value.input;
  const pair = parseApplicationGraphPair(operation, input);
  if (!pair.ok) return pair;
  const { left, right } = pair.value;
  const identities = javaScriptExportShapeIdentitiesSchema.safeParse({
    left: left.evidence,
    right: right.evidence,
  });
  if (!identities.success)
    return err(
      analysisInputErrorFromIssues(operation, identities.error.issues, input),
    );
  const result = compareJavaScriptExportShapes({
    left: {
      evidenceId: left.evidence.evidence_id,
      graph: left.graph,
      modulePath: input.left_module_path,
      exportName: input.left_export_name,
    },
    right: {
      evidenceId: right.evidence.evidence_id,
      graph: right.graph,
      modulePath: input.right_module_path,
      exportName: input.right_export_name,
    },
  });
  const evidence = createJavaScriptExportShapeComparisonEvidence(
    {
      left_evidence_id: left.evidence.evidence_id,
      right_evidence_id: right.evidence.evidence_id,
      left_module_path: input.left_module_path,
      left_export_name: input.left_export_name,
      right_module_path: input.right_module_path,
      right_export_name: input.right_export_name,
    },
    result,
  );
  return ok({ evidence, result, sources: [left.evidence, right.evidence] });
};
