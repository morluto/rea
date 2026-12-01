import { projectArtifactIntegrityDetails } from "./artifactIntegrity.js";
import {
  cleanupRetryRecovery,
  cleanupRetryRemediation,
  type AnalysisErrorRecovery,
} from "./analysisErrorRecovery.js";
import { jsonValueSchema, type JsonValue } from "./jsonValue.js";
import { isImmutableJsonSnapshot } from "./immutableJson.js";

import {
  analysisErrorCategory,
  UNRETAINED_EVIDENCE_EXPORT_GUIDANCE,
  analysisErrorRelatedInputs,
  analysisErrorRemediationAction,
  analysisErrorUserMessage,
  assertKnownAnalysisError,
  hasAnalysisContinuingCallerGuidance,
} from "./analysisErrorPresentation.js";
import {
  AnalysisAccessDeniedError,
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisTargetFailureError,
  AnalysisInputError,
  AnalysisOutputError,
  AnalysisTimeoutError,
  AnalysisResourceConstraintError,
} from "./analysisErrorCore.js";
import {
  TARGET_FAILURE_PROJECTIONS,
  targetFailureDetails,
  targetFailureRetry,
  type TargetFailureRetry,
} from "./targetFailure.js";
import {
  ArtifactOperationError,
  integrityCheckMeansChanged,
} from "./artifactOperationError.js";
import {
  BinaryTargetError,
  ConfigurationError,
} from "./configurationErrors.js";
import { BrowserObservationError } from "./browserObservationError.js";
import {
  AnalysisSnapshotMismatchError,
  EvidenceFileError,
  EvidenceIntegrityError,
  EvidenceReferenceError,
} from "./evidenceErrors.js";
import { ProviderAdapterError } from "./providerAdapterError.js";
import { ProviderSelectionError } from "./providerSelectionError.js";
import { UnknownRegistryError } from "./unknownRegistryError.js";
import {
  primaryAnalysisError,
  resolvedAnalysisError,
  sourcePublicationRecoveryOf,
  type AnalysisCallerLifetime,
  type AnalysisError,
  type AnalysisErrorOptions,
  type AnalysisRelatedInputs,
} from "./analysisErrorBase.js";
import { invocationLimit } from "./analysisSettingDefinitions.js";
import { analysisErrorRefusal } from "./analysisErrorRefusal.js";
import { analysisRefusalDetails } from "./analysisRefusal.js";
import {
  classifyAnalysisError,
  type AnalysisRetryClass,
} from "./analysisErrorClassification.js";
import { isRecord } from "../kernel/isRecord.js";
import { reportedParseLimit } from "./parseFailure.js";

/**
 * Inputs the recovery names, by contract field and operation name. Each
 * adapter renders them in its own spelling.
 */
const relatedInputDetails = (
  related: AnalysisRelatedInputs | undefined,
): Record<string, JsonValue> => ({
  ...(related?.parameters === undefined || related.parameters.length === 0
    ? {}
    : { related_parameters: [...related.parameters] }),
  ...(related?.operations === undefined || related.operations.length === 0
    ? {}
    : { related_operations: [...related.operations] }),
  ...(related?.providers === undefined || related.providers.length === 0
    ? {}
    : { related_providers: [...related.providers] }),
});

/**
 * Project expected failures into exhaustive, secret-safe caller fields. The
 * default describes a continuing caller, such as an MCP connection, and is
 * also the adapter-independent form retained inside Evidence. An adapter that
 * releases its provider session and runtime after this request, such as a
 * one-shot CLI command, passes `"invocation"`.
 */
export const projectAnalysisError = (
  error: AnalysisError,
  callerLifetime: AnalysisCallerLifetime = "continuing",
): AnalysisErrorProjection =>
  projectError(
    error,
    {
      capturedOutput: true,
      partialObservation: true,
      secondary: true,
    },
    callerLifetime,
  );

/** Cleanup history references output retained by its enclosing error owner. */
export const projectAnalysisErrorWithoutCapturedOutput = (
  error: AnalysisError,
  callerLifetime: AnalysisCallerLifetime = "continuing",
): AnalysisErrorProjection =>
  projectError(
    error,
    {
      capturedOutput: false,
      partialObservation: true,
      secondary: true,
    },
    callerLifetime,
  );

/** Bounded fallback when the completed observation itself cannot be delivered. */
export const projectAnalysisErrorWithoutPartialObservation = (
  error: AnalysisError,
  callerLifetime: AnalysisCallerLifetime = "continuing",
): AnalysisErrorProjection =>
  projectError(
    error,
    {
      capturedOutput: true,
      partialObservation: false,
      secondary: true,
    },
    callerLifetime,
  );

export interface UnretainedEvidenceCandidate {
  readonly field: "partial_observation" | "completed_observation";
  readonly secondaryPath: readonly number[];
  readonly value: JsonValue;
}

/** Enumerate recoveries owned by this projection, including secondary failures. */
export function* unretainedEvidenceCandidates(
  projected: AnalysisErrorProjection,
  secondaryPath: readonly number[] = [],
): Generator<UnretainedEvidenceCandidate> {
  for (const field of [
    "partial_observation",
    "completed_observation",
  ] as const) {
    const value = projected.details?.[field];
    if (
      isRecord(value) &&
      (value.kind === "unretained-evidence" ||
        value.kind === "unretained-observation" ||
        value.kind === "inline-evidence")
    )
      yield { field, secondaryPath, value };
  }
  const secondary = projected.details?.secondary_failures;
  if (!Array.isArray(secondary)) return;
  for (const [index, failure] of secondary.entries()) {
    if (
      typeof failure !== "object" ||
      failure === null ||
      Array.isArray(failure)
    )
      continue;
    const remediation = failure.remediation;
    if (
      typeof remediation !== "object" ||
      remediation === null ||
      Array.isArray(remediation) ||
      typeof remediation.action !== "string"
    )
      continue;
    yield* unretainedEvidenceCandidates(
      failure as unknown as AnalysisErrorProjection,
      [...secondaryPath, index],
    );
  }
}

/** Omit one explicitly unretained recovery when a complete reply cannot fit. */
export const omitUnretainedEvidenceFromError = (
  projected: AnalysisErrorProjection,
  limit: {
    readonly constraint: "receive-buffer" | "string-length";
    readonly bytesAtLeast: number;
  },
  candidate: UnretainedEvidenceCandidate,
): AnalysisErrorProjection | undefined => {
  const { field, secondaryPath } = candidate;
  if (secondaryPath.length > 0) {
    const [index, ...rest] = secondaryPath;
    const secondary = projected.details?.secondary_failures;
    if (!Array.isArray(secondary) || index === undefined) return undefined;
    const failure = secondary[index];
    if (
      typeof failure !== "object" ||
      failure === null ||
      Array.isArray(failure)
    )
      return undefined;
    const omitted = omitUnretainedEvidenceFromError(
      failure as unknown as AnalysisErrorProjection,
      limit,
      { ...candidate, secondaryPath: rest },
    );
    if (omitted === undefined) return undefined;
    return {
      ...projected,
      details: {
        ...projected.details,
        secondary_failures: secondary.map((item, i) =>
          i === index ? omitted : item,
        ),
      },
    };
  }
  const partial = projected.details?.[field];
  if (
    typeof partial !== "object" ||
    partial === null ||
    Array.isArray(partial) ||
    (partial.kind !== "unretained-evidence" &&
      partial.kind !== "unretained-observation" &&
      partial.kind !== "inline-evidence")
  ) {
    return undefined;
  }
  const { [field]: _partial, ...details } = projected.details!;
  const evidence = partial.evidence;
  const evidenceId = isRecord(evidence) ? evidence.evidence_id : undefined;
  const retention =
    partial.kind === "inline-evidence"
      ? typeof partial.retention === "string"
        ? partial.retention
        : "unknown"
      : "unretained";
  return {
    ...projected,
    remediation: {
      action: `${projected.remediation.action} ${recoveryOmissionRemediation(retention)}`,
    },
    details: {
      ...details,
      [`${field}_omitted`]: {
        reason: "mcp-response-limit",
        retention,
        constraint: limit.constraint,
        original_response_bytes_at_least: limit.bytesAtLeast,
        ...(typeof evidenceId === "string" ? { evidence_id: evidenceId } : {}),
        ...(field === "completed_observation"
          ? { source_closure: "not-established" }
          : {}),
      },
    },
  };
};

/** Explain the delivered omission without inferring ledger membership. */
export const recoveryOmissionRemediation = (retention: string): string =>
  retention === "unretained"
    ? "The omitted observation was not retained and could not fit within MCP delivery limits."
    : retention === "unknown"
      ? "The omitted observation's retention is unknown, and it could not fit within MCP delivery limits."
      : "The observation could not fit within MCP delivery limits.";

/** A child failure embedded in a composed error's diagnostics. */
export interface AnalysisChildFailure {
  readonly error: AnalysisError;
  /** Omit output that the composing error already retains. */
  readonly capturedOutput?: "omit";
  /** Omit recovery facts retained by the composing error. */
  readonly omitRecovery?: boolean;
}

/**
 * Record child failures as composition-time snapshots, so cleanup history
 * keeps the state it had. The invocation form is recorded only when a child's
 * projection depends on the caller lifetime; the final projection selects it.
 */
export const childFailureDiagnostics = (
  children: Readonly<Record<string, AnalysisChildFailure>>,
  diagnostics: Readonly<Record<string, JsonValue>> = {},
): Pick<AnalysisErrorOptions, "diagnostics" | "invocationDiagnostics"> => {
  const entries = Object.entries(children);
  const project = (
    { error, capturedOutput, omitRecovery }: AnalysisChildFailure,
    callerLifetime: AnalysisCallerLifetime,
  ) =>
    projectError(
      error,
      {
        capturedOutput: capturedOutput !== "omit",
        partialObservation: omitRecovery !== true,
        secondary: omitRecovery !== true,
      },
      callerLifetime,
    );
  const continuing = {
    ...diagnostics,
    ...Object.fromEntries(
      entries.map(([key, child]) => [key, project(child, "continuing")]),
    ),
  };
  const varying = entries.filter(([, { error, omitRecovery }]) =>
    projectionDependsOnCallerLifetime(error, omitRecovery !== true),
  );
  return varying.length === 0
    ? { diagnostics: continuing }
    : {
        diagnostics: continuing,
        invocationDiagnostics: {
          ...continuing,
          ...Object.fromEntries(
            varying.map(([key, child]) => [key, project(child, "invocation")]),
          ),
        },
      };
};

/** Check the primary chain and the secondary failures included in its projection. */
const projectionDependsOnCallerLifetime = (
  error: AnalysisError,
  includeSecondary: boolean,
): boolean => {
  const chainDepends = (first: AnalysisError): boolean => {
    for (
      let node: AnalysisError | undefined = first;
      node !== undefined;
      node = node.cleanupPrimary
    )
      if (
        node.limit !== undefined ||
        hasAnalysisContinuingCallerGuidance(node) ||
        node.invocationDiagnostics !== undefined ||
        node.workflowUnknownPublication !== undefined
      )
        return true;
    return false;
  };
  if (chainDepends(error)) return true;
  if (!includeSecondary) return false;
  for (
    let node: AnalysisError | undefined = error;
    node !== undefined;
    node = node.cleanupPrimary
  )
    if (node.secondaryFailures.some(chainDepends)) return true;
  return false;
};

const projectError = (
  error: AnalysisError,
  options: {
    readonly capturedOutput: boolean;
    readonly partialObservation: boolean;
    readonly secondary: boolean;
  },
  callerLifetime: AnalysisCallerLifetime,
): AnalysisErrorProjection => {
  const composed = error;
  error = resolvedAnalysisError(error);
  let diagnosticSource = error;
  while (
    diagnosticSource.diagnostics === undefined &&
    diagnosticSource.cleanupPrimary !== undefined
  )
    diagnosticSource = diagnosticSource.cleanupPrimary;
  const diagnostics = diagnosticSource.diagnosticsFor(callerLifetime);
  const cleanupHistory =
    composed === error ? undefined : composed.diagnosticsFor(callerLifetime);
  const capturedOutput = composed.capturedOutput ?? error.capturedOutput;
  const publication = sourcePublicationRecoveryOf(composed);
  const secondary = new Set<AnalysisError>();
  for (
    let owner: AnalysisError | undefined = composed;
    owner !== undefined;
    owner = owner.cleanupPrimary
  ) {
    for (const failure of owner.secondaryFailures) secondary.add(failure);
  }
  let partialObservation =
    composed.partialObservation ??
    error.partialObservation ??
    publication?.source;
  for (
    let owner = composed.cleanupPrimary;
    partialObservation === undefined && owner !== undefined;
    owner = owner.cleanupPrimary
  )
    partialObservation = owner.partialObservation;
  let argumentObservations =
    composed.argumentObservations.length > 0
      ? composed.argumentObservations
      : error.argumentObservations;
  for (
    let owner = composed.cleanupPrimary;
    argumentObservations.length === 0 && owner !== undefined;
    owner = owner.cleanupPrimary
  )
    argumentObservations = owner.argumentObservations;
  const completedSourceObservation =
    publication?.completed.kind === "omitted"
      ? undefined
      : publication?.completed;
  const completedSourceOmission =
    publication?.completed.kind === "omitted"
      ? {
          reason: publication.completed.reason,
          source_closure: publication.completed.source_closure,
        }
      : undefined;
  // A finalizer can add a report above the semantic primary, including while
  // its cleanup is pending or beneath another cleanup composition.
  let cleanupReport = composed.cleanupReport;
  for (
    let owner = composed.cleanupPrimary;
    cleanupReport === undefined && owner !== undefined;
    owner = owner.cleanupPrimary
  )
    cleanupReport = owner.cleanupReport;
  assertKnownAnalysisError(error);
  const primary = primaryAnalysisError(error);
  assertKnownAnalysisError(primary);
  const underlyingCode = underlyingErrorCode(primary);
  const code = error.cleanupIncomplete ? "cleanup_incomplete" : underlyingCode;
  const primaryDetails = errorDetails(primary);
  const refusal = analysisErrorRefusal(primary);
  const unknownPublication =
    composed.workflowUnknownPublication ?? primary.workflowUnknownPublication;
  const details = {
    ...primaryDetails,
    ...(unknownPublication === undefined
      ? {}
      : {
          workflow_unknown_publication: {
            ...unknownPublication,
            evidence_retention:
              callerLifetime === "invocation" &&
              unknownPublication.evidence_retention === "retained"
                ? "invocation-only"
                : unknownPublication.evidence_retention,
          },
        }),
    ...(primary.limit === undefined
      ? {}
      : {
          limit:
            callerLifetime === "invocation"
              ? { ...invocationLimit(primary.limit) }
              : { ...primary.limit },
        }),
    ...(refusal === undefined
      ? {}
      : { refusal: analysisRefusalDetails(refusal) }),
    ...relatedInputDetails(analysisErrorRelatedInputs(primary)),
    ...(!options.secondary || secondary.size === 0
      ? {}
      : {
          secondary_failures: [...secondary].map((failure) =>
            projectError(
              failure,
              { ...options, secondary: false },
              callerLifetime,
            ),
          ),
        }),
    ...(cleanupReport === undefined
      ? {}
      : { cleanup_report: jsonValueSchema.parse(cleanupReport) }),
    ...(diagnostics === undefined
      ? {}
      : {
          diagnostics,
          ...(primaryDetails?.diagnostics === undefined
            ? {}
            : { provider_diagnostics: primaryDetails.diagnostics }),
        }),
    ...(cleanupHistory === undefined
      ? {}
      : { cleanup_history: cleanupHistory }),
    ...(error.cleanupIncomplete
      ? {
          cleanup: "incomplete",
          resources: [...error.cleanupResources],
          ...(error.cleanup === undefined
            ? {}
            : { cleanup_reason: error.cleanup.reason }),
          execution_failure:
            primaryDetails?.execution_failure ?? underlyingCode,
        }
      : {}),
    ...(!options.capturedOutput || capturedOutput === undefined
      ? {}
      : {
          captured_output: {
            ...capturedOutput,
          },
        }),
    ...(!options.partialObservation || partialObservation === undefined
      ? {}
      : {
          partial_observation: isImmutableJsonSnapshot(partialObservation)
            ? partialObservation
            : jsonValueSchema.parse(partialObservation),
        }),
    ...(!options.partialObservation || argumentObservations.length === 0
      ? {}
      : {
          argument_observations: argumentObservations.map(
            ({ argument, observation }) => ({
              argument,
              observation: isImmutableJsonSnapshot(observation)
                ? observation
                : jsonValueSchema.parse(observation),
            }),
          ),
        }),
    ...(!options.partialObservation || completedSourceObservation === undefined
      ? {}
      : {
          completed_observation: isImmutableJsonSnapshot(
            completedSourceObservation,
          )
            ? completedSourceObservation
            : jsonValueSchema.parse(completedSourceObservation),
        }),
    ...(!options.partialObservation || completedSourceOmission === undefined
      ? {}
      : { completed_observation_omitted: completedSourceOmission }),
  };
  // The retained cleanup owner's retry precedes the failed operation's hint.
  const cleanupRetry = error.cleanupRetry;
  const recovery =
    cleanupRetry === undefined
      ? errorRecovery(error)
      : cleanupRetryRecovery(cleanupRetry);
  const remediation = analysisErrorRemediationAction(error, callerLifetime);
  const retryClass = analysisErrorRetry(error);
  const includesUnretainedEvidence =
    options.partialObservation &&
    [partialObservation, completedSourceObservation].some(
      (observation) =>
        typeof observation === "object" &&
        observation !== null &&
        "kind" in observation &&
        observation.kind === "unretained-evidence",
    );
  const retentionGuidance =
    error instanceof AnalysisResourceConstraintError &&
    error.resource === "capacity" &&
    includesUnretainedEvidence
      ? ` ${UNRETAINED_EVIDENCE_EXPORT_GUIDANCE}`
      : "";
  const publicationRemediation =
    callerLifetime === "continuing" &&
    unknownPublication?.evidence_retention === "retained"
      ? " Use get_evidence_bundle with the Evidence ID in details.workflow_unknown_publication to retrieve the completed result; use list_unknowns to inspect recorded questions. Publication stopped at the reported index; later questions were not checked in this attempt."
      : "";
  return {
    code,
    category: analysisErrorCategory(error),
    message: analysisErrorUserMessage(error, callerLifetime),
    // `retryable` keeps its contract meaning: the unchanged request may
    // succeed. Only the producer's retry class says so.
    retryable: retryClass === "same_call",
    retry_class: retryClass,
    remediation: {
      action:
        cleanupRetry === undefined
          ? `${remediation}${retentionGuidance}${publicationRemediation}`
          : `${remediation}${retentionGuidance} ${cleanupRetryRemediation(cleanupRetry)}${publicationRemediation}`,
    },
    ...(error instanceof AnalysisTargetFailureError &&
    code !== "cleanup_incomplete"
      ? { retry: targetFailureRetry(error.failure) }
      : {}),
    // Every producer of a changed target, typed or not, takes the changed
    // kind's retry hint.
    ...(code === "artifact_changed"
      ? { retry: TARGET_FAILURE_PROJECTIONS.changed.retry }
      : {}),
    ...(recovery === undefined ? {} : { recovery }),
    ...(Object.keys(details).length === 0 ? {} : { details }),
  };
};

/**
 * The retry class the failure's producer declared. Owned resources that are
 * still unreleased must settle before the request can run again, so no
 * failure with incomplete cleanup is `same_call`.
 */
export const analysisErrorRetry = (
  error: AnalysisError,
): AnalysisRetryClass => {
  const { retry } = classifyAnalysisError(primaryAnalysisError(error));
  return retry === "same_call" && error.cleanupIncomplete
    ? "change_first"
    : retry;
};

const errorRecovery = (
  error: AnalysisError,
): AnalysisErrorRecovery | undefined => {
  if (error instanceof AnalysisInputError)
    return error.conformsToInputContract
      ? undefined
      : { kind: "inspect_input_contract", operation: error.operation };
  if (error instanceof AnalysisTimeoutError)
    return {
      kind: "inspect_timeout_state",
      operation: error.operation,
      timeout_ms: error.timeoutMs,
    };
  return undefined;
};

const underlyingErrorCode = (
  error: AnalysisError,
): AnalysisErrorProjection["code"] =>
  // A capture whose cleanup did not finish names that as its execution failure.
  error._tag === "ProcessCaptureError" && error.cleanupIncomplete
    ? "cleanup_incomplete"
    : classifyAnalysisError(error).code;

const errorDetails = (
  error: AnalysisError,
): Readonly<Record<string, JsonValue>> | undefined =>
  error.ownPresentation()?.details ??
  requestErrorDetails(error) ??
  artifactStateErrorDetails(error) ??
  providerErrorDetails(error) ??
  lifecycleErrorDetails(error);

const requestErrorDetails = (
  error: AnalysisError,
): Readonly<Record<string, JsonValue>> | undefined => {
  if (error instanceof AnalysisTargetFailureError)
    return {
      operation: error.operation,
      path: error.path,
      reason: error.failure.detail,
      ...targetFailureDetails(error.failure),
    };
  if (error instanceof AnalysisResourceConstraintError)
    return {
      operation: error.operation,
      resource: error.resource,
      reason: error.reason,
      reported_limits: error.reportedLimits,
      ...(error.requestSent === undefined
        ? {}
        : { request_sent: error.requestSent }),
    };
  if (error instanceof AnalysisArtifactChangedError)
    return {
      operation: error.operation,
      path: error.path,
      reason: error.reason,
      boundary: "stable-artifact-read",
      ...(error.integrityCheck === undefined
        ? {}
        : { integrity_check: error.integrityCheck }),
    };
  if (error instanceof AnalysisAccessDeniedError)
    return {
      operation: error.operation,
      path: error.path,
      system_code: error.systemCode,
      boundary: "filesystem-read",
    };
  if (error instanceof AnalysisOutputError)
    return {
      operation: error.operation,
      reason: error.reason,
      ...(error.diagnostics === undefined
        ? {}
        : { diagnostics: error.diagnostics }),
    };
  if (error instanceof AnalysisInputError && error.issues.length > 0)
    return {
      operation: error.operation,
      issues: error.issues.map((issue) => ({
        path: [...issue.path],
        reason: issue.reason,
        ...(issue.message === undefined ? {} : { message: issue.message }),
        ...(issue.expected === undefined ? {} : { expected: issue.expected }),
        ...(issue.observed === undefined ? {} : { observed: issue.observed }),
        ...(issue.minimum === undefined ? {} : { minimum: issue.minimum }),
        ...(issue.maximum === undefined ? {} : { maximum: issue.maximum }),
      })),
    };
  if (error instanceof EvidenceReferenceError)
    return {
      evidence_id: error.evidenceId,
      reason: error.reason,
      ...(typeof error.diagnostics?.operation === "string"
        ? { operation: error.diagnostics.operation }
        : {}),
      ...(error.referenceScope === undefined
        ? {}
        : { reference_scope: error.referenceScope }),
      expected: error.expected,
      actual: error.actual,
    };
  if (error instanceof AnalysisSnapshotMismatchError)
    return {
      reason: error.message,
      ...(error.bindingMismatch === undefined
        ? {}
        : { binding_mismatch: jsonValueSchema.parse(error.bindingMismatch) }),
    };
  if (error instanceof EvidenceIntegrityError)
    return {
      reason: error.message,
      ...(error.side === undefined ? {} : { side: error.side }),
      ...(error.issuePath === undefined
        ? {}
        : { issue_path: [...error.issuePath] }),
      ...(error.constraint === undefined
        ? {}
        : { constraint: error.constraint }),
      ...(error.remainingIssueCount === undefined
        ? {}
        : { remaining_issue_count: error.remainingIssueCount }),
    };
  return undefined;
};

const artifactStateErrorDetails = (
  error: AnalysisError,
): Readonly<Record<string, JsonValue>> | undefined => {
  if (error instanceof ArtifactOperationError && error.artifactDetails)
    return {
      ...projectArtifactIntegrityDetails(error.artifactDetails),
      ...(error.integrityCheck === undefined
        ? {}
        : { integrity_check: error.integrityCheck }),
    };
  if (error instanceof ArtifactOperationError)
    return {
      operation: error.operation,
      reason: error.reason,
      ...(error.reason === "integrity" &&
      integrityCheckMeansChanged(error.integrityCheck)
        ? { failure_kind: "changed" }
        : {}),
      ...(error.reason === "limit" ? { truncated: true } : {}),
      ...(error.detail === undefined ? {} : { detail: error.detail }),
      ...(error.boundary === undefined ? {} : { boundary: error.boundary }),
      ...(error.integrityCheck === undefined
        ? {}
        : { integrity_check: error.integrityCheck }),
      ...(error.readerLimit === undefined
        ? {}
        : { reader_limit: { ...error.readerLimit } }),
      ...(error.parserLimit === undefined
        ? {}
        : { reported_limits: reportedParseLimit(error.parserLimit) }),
      ...(error.admission === undefined
        ? {}
        : {
            admission: error.admission.kind,
            ...(error.admission.kind === "asar-header"
              ? {
                  maximum_header_bytes: error.admission.maximumBytes,
                  maximum_header_bytes_source: error.admission.source,
                  setting: "REA_ASAR_MAX_HEADER_BYTES",
                }
              : {
                  maximum_listing_bytes: error.admission.maximumBytes,
                  maximum_listing_bytes_source: error.admission.source,
                  setting: "REA_ASAR_MAX_LISTING_BYTES",
                }),
          }),
    };
  if (error instanceof UnknownRegistryError)
    return {
      reason: error.reason,
      ...(error.constraint === undefined
        ? {}
        : { constraint: error.constraint }),
      ...(error.facts.currentRevision === undefined
        ? {}
        : { current_revision: error.facts.currentRevision }),
      ...(error.facts.existingUnknownId === undefined
        ? {}
        : { existing_unknown_id: error.facts.existingUnknownId }),
    };
  if (error instanceof EvidenceFileError)
    return {
      operation: error.operation,
      reason: error.reason,
      ...(error.reason === "path-limit" ? { boundary: "filesystem-path" } : {}),
      ...(error.detectedKind === undefined
        ? {}
        : { detected_kind: error.detectedKind }),
      ...(error.systemCode === undefined
        ? {}
        : { system_code: error.systemCode }),
      ...(error.path === undefined ? {} : { path: error.path }),
      ...(error.contentIssues === undefined
        ? {}
        : {
            content_issues: error.contentIssues.map((issue) => ({
              ...issue,
              path: [...issue.path],
            })),
          }),
      ...(error.published === undefined
        ? {}
        : {
            published: true,
            bytes: error.published.bytes,
            ...(error.published.path === undefined
              ? {}
              : { published_path: error.published.path }),
          }),
    };
  return undefined;
};

const providerErrorDetails = (
  error: AnalysisError,
): Readonly<Record<string, JsonValue>> | undefined => {
  if (error instanceof AnalysisCapabilityUnavailableError)
    return {
      provider_id: error.providerId,
      operation: error.operation,
      reason: error.reason,
      ...(error.alternatives.length === 0
        ? {}
        : { alternatives: [...error.alternatives] }),
    };
  if (error instanceof ProviderSelectionError)
    return {
      operation: error.operation,
      selection_reason: error.reason,
      requested_provider_id: error.requestedProviderId,
      candidate_ids: [...error.candidateIds],
      rejections: error.rejections.map((rejection) => ({
        provider_id: rejection.providerId,
        origin: rejection.origin,
        code: rejection.code,
        reason: rejection.reason,
        ...(rejection.remediation === undefined
          ? {}
          : { remediation: rejection.remediation }),
        diagnostics: rejection.diagnostics,
      })),
    };
  if (error instanceof ProviderAdapterError)
    return {
      provider_id: error.providerId,
      operation: error.operation,
      ...(error.cleanupIncomplete
        ? {
            cleanup: "incomplete",
            resources: [...error.cleanupResources],
          }
        : {}),
    };
  if (error instanceof BrowserObservationError) {
    const primaryReason = primaryBrowserFailureReason(error);
    return {
      operation: error.operation,
      reason: error.reason,
      ...(error.reportedLimits === undefined
        ? {}
        : { reported_limits: error.reportedLimits }),
      ...(error.cleanupIncomplete
        ? {
            cleanup: "incomplete",
            resources: [...error.cleanupResources],
            ...(primaryReason === undefined
              ? {}
              : { primary_reason: primaryReason }),
          }
        : {}),
    };
  }
  return undefined;
};

const primaryBrowserFailureReason = (
  error: BrowserObservationError,
): string | undefined => {
  const aggregate = error.cause instanceof AggregateError;
  const primary =
    error.cause instanceof AggregateError ? error.cause.errors[0] : error.cause;
  if (primary instanceof BrowserObservationError) return primary.reason;
  if (primary instanceof AnalysisCancelledError) return "cancelled";
  if (primary instanceof AnalysisTimeoutError) return "timeout";
  if (typeof primary === "object" && primary !== null && "_tag" in primary)
    return typeof primary._tag === "string"
      ? primary._tag
      : "execution_failure";
  return aggregate ? "execution_failure" : undefined;
};

const lifecycleErrorDetails = (
  error: AnalysisError,
): Readonly<Record<string, JsonValue>> | undefined => {
  if (error instanceof AnalysisCancelledError)
    return {
      operation: error.operation,
      cleanup: error.cleanupIncomplete ? "incomplete" : "complete",
      ...(error.cleanup === undefined || !error.cleanupIncomplete
        ? {}
        : {
            cleanup_reason: error.cleanup.reason,
            resources: [...error.cleanup.resources],
            execution_failure: "cancelled",
          }),
    };
  if (error instanceof AnalysisTimeoutError)
    return {
      operation: error.operation,
      timeout_ms: error.timeoutMs,
      ...(error.cleanup === undefined || !error.cleanupIncomplete
        ? {}
        : {
            cleanup: "incomplete",
            cleanup_reason: error.cleanup.reason,
            resources: [...error.cleanup.resources],
          }),
    };
  if (error._tag === "ProcessCaptureError" && error.cleanupIncomplete)
    return {
      cleanup: "incomplete",
      resources: [...error.cleanupResources],
      ...(error.cleanupReport === undefined
        ? {}
        : { cleanup_report: jsonValueSchema.parse(error.cleanupReport) }),
      ...(error.executionFailure === undefined
        ? {}
        : { execution_failure: error.executionFailure }),
    };
  if (error._tag === "ProcessCaptureError") {
    const details = {
      ...(error.userCategory === "cancelled"
        ? { operation: "process_capture", cleanup: "complete" }
        : {}),
      ...(error.cleanupReport === undefined
        ? {}
        : { cleanup_report: jsonValueSchema.parse(error.cleanupReport) }),
      ...(error.executionFailure === undefined
        ? {}
        : { execution_failure: error.executionFailure }),
    };
    return Object.keys(details).length === 0 ? undefined : details;
  }
  if (error instanceof ConfigurationError && error.settings.length > 0)
    return {
      settings: error.settings.map((issue) => ({
        setting: issue.setting,
        constraint: issue.constraint,
        ...(issue.update_mode === undefined
          ? {}
          : { update_mode: issue.update_mode }),
        ...(issue.pending_restart === undefined
          ? {}
          : { pending_restart: issue.pending_restart }),
      })),
    };
  if (error instanceof BinaryTargetError)
    return {
      path: error.path,
      reason: error.reason,
      ...(error.constraint === undefined
        ? {}
        : { constraint: error.constraint }),
      ...(error.field === undefined ? {} : { field: error.field }),
      ...(error.infoPlist === undefined ? {} : { info_plist: error.infoPlist }),
      ...(error.probedPaths === undefined
        ? {}
        : { probed_paths: [...error.probedPaths] }),
      ...(error.systemCode === undefined
        ? {}
        : { system_code: error.systemCode, boundary: "filesystem-read" }),
    };
  return undefined;
};

export interface AnalysisErrorProjection extends Readonly<
  Record<string, JsonValue>
> {
  readonly code:
    | "invalid_request"
    | "access_denied"
    | "artifact_changed"
    | "unreadable_output"
    | "capability_unavailable"
    | "unsupported_target"
    | "provider_unavailable"
    | "provider_timeout"
    | "resource_constraint"
    | "cancelled"
    | "artifact_integrity_mismatch"
    | "artifact_operation_failed"
    | "evidence_integrity_mismatch"
    | "partial"
    | "target_integrity_mismatch"
    | "input_conflict"
    | "host_io_failed"
    | "process_capture_failed"
    | "cleanup_incomplete"
    | "revision_conflict"
    | "configuration_invalid"
    | "target_unavailable"
    | "execution_failure";
  readonly category:
    | "invalid_input"
    | "unsupported_provider"
    | "unsupported_target"
    | "integrity_mismatch"
    | "partial"
    | "cancelled"
    | "timeout"
    | "resource_constraint"
    | "unavailable"
    | "execution_failure";
  readonly message: string;
  /** True exactly when `retry_class` is `same_call`. */
  readonly retryable: boolean;
  /**
   * What the caller must do before the request can succeed, as its producer
   * declared. Every projection this release builds sets it; an error retained
   * by an earlier release may lack it.
   */
  readonly retry_class?: AnalysisRetryClass;
  /** A target failure's retry hint, derived from its kind. */
  readonly retry?: TargetFailureRetry;
  readonly remediation: Readonly<{
    action: string;
  }>;
  readonly recovery?: AnalysisErrorRecovery;
  readonly details?: Readonly<Record<string, JsonValue>>;
}
