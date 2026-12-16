import { unescapeJsonPointerToken } from "./jsonPointer.js";
import { redactSelectorRecovery } from "./selectorRecovery.js";
import { BrowserObservationError } from "./browserObservationError.js";
import {
  EvidenceFileError,
  hardlinkPublicationRecovery,
} from "./evidenceErrors.js";
import { withProjectedCleanupResources } from "./analysisErrorCleanup.js";
import type { AnalysisError } from "./analysisErrorBase.js";
import {
  AnalysisAccessDeniedError,
  AnalysisArtifactChangedError,
  AnalysisInputError,
  type AnalysisInputErrorOptions,
  type AnalysisInputIssue,
  AnalysisOutputError,
  AnalysisCapabilityUnavailableError,
  AnalysisResourceConstraintError,
  resourceConstraintRecovery,
  AnalysisCancelledError,
  AnalysisTimeoutError,
  cancelledBy,
} from "./analysisErrorCore.js";
import { redactExplicitText } from "./explicitSensitiveValues.js";
import type { JsonValue } from "./jsonValue.js";
import { ProviderAdapterError } from "./providerAdapterError.js";
import { ProviderCleanupError } from "./providerCleanupError.js";
import {
  fileSnapshotPartialObservationSchema,
  type FileSnapshotPartialObservation,
} from "./fileSnapshotObservation.js";

/** Exclude whole identity values; redacted text is no longer a path or digest. */
const excludeSnapshotIdentity = (
  value: unknown,
  text: (value: string) => string,
): FileSnapshotPartialObservation | undefined => {
  if (
    value === null ||
    typeof value !== "object" ||
    !("kind" in value) ||
    (value.kind !== "file-snapshot-hash" && value.kind !== "file-snapshot-read")
  )
    return undefined;
  const parsed = fileSnapshotPartialObservationSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const snapshot = parsed.data;
  const exclude = (identity: string | null): string | null =>
    identity !== null && text(identity) !== identity ? null : identity;
  const path = exclude(snapshot.path);
  if (snapshot.kind === "file-snapshot-hash") {
    const sha256 = exclude(snapshot.sha256);
    return { ...snapshot, path, sha256 };
  }
  const admitted_sha256 = exclude(snapshot.admitted_sha256);
  return { ...snapshot, path, admitted_sha256 };
};

const redactSensitivePointer = (
  pointer: string,
  text: (value: string) => string,
): string => {
  let parent = "";
  for (const segment of pointer.split("/").slice(1)) {
    const decoded = unescapeJsonPointerToken(segment);
    const child = `${parent}/${segment}`;
    if (text(decoded) !== decoded || text(child) !== child) return parent;
    parent = child;
  }
  return parent;
};

/** Exclude explicit literals from common acquisition/decoder failures, preserving typed diagnostics. */
export const redactExplicitFailure = (
  error: AnalysisError,
  values: readonly string[],
): AnalysisError => {
  if (values.length === 0) return error;
  return redactSensitiveFailure(error, (value) =>
    redactExplicitText(value, values),
  );
};

/** Apply the producer's parsed sensitivity rules without exporting resolved secrets. */
export const redactSensitiveFailure = (
  error: AnalysisError,
  text: (value: string) => string,
): AnalysisError => {
  const snapshot = excludeSnapshotIdentity(error.partialObservation, text);
  if (snapshot !== undefined) error.partialObservation = snapshot;
  const redacted = redactFailure(error, text);
  // Other observation owners already apply their format-aware exclusions.
  if (redacted !== error && error.partialObservation !== undefined)
    redacted.retainPartialObservation(error.partialObservation);
  if (redacted !== error)
    for (const secondary of error.secondaryFailures)
      redacted.retainSecondaryFailure(redactSensitiveFailure(secondary, text));
  return redacted === error ? error : mirrorCleanup(error, redacted, text);
};

/** An input refusal's own text and contract side, with sensitive values redacted. */
const inputRefusalText = (
  error: AnalysisInputError,
  text: (value: string) => string,
  json: (value: JsonValue) => JsonValue,
): AnalysisInputErrorOptions => {
  const userMessage =
    error.userMessage === undefined ? undefined : text(error.userMessage);
  const remediationAction =
    error.remediationAction === undefined
      ? undefined
      : text(error.remediationAction);
  if (error.ambiguousSelector !== undefined)
    return {
      // Candidates are target values and may hold an excluded one.
      ambiguousSelector: {
        field: error.ambiguousSelector.field,
        candidates: error.ambiguousSelector.candidates.map(json),
      },
      ...(userMessage === undefined ? {} : { userMessage }),
      ...(remediationAction === undefined ? {} : { remediationAction }),
    };
  // A conforming refusal always carries both; the constructor requires them.
  if (error.conformsToInputContract && userMessage !== undefined) {
    if (error.selectorRecovery !== undefined)
      return {
        conformsToInputContract: true,
        userMessage,
        selectorRecovery: redactSelectorRecovery(error.selectorRecovery, text),
      };
    if (remediationAction !== undefined)
      return { conformsToInputContract: true, userMessage, remediationAction };
  }
  return {
    ...(userMessage === undefined ? {} : { userMessage }),
    ...(remediationAction === undefined ? {} : { remediationAction }),
  };
};

const redactFailure = (
  error: AnalysisError,
  text: (value: string) => string,
): AnalysisError => {
  const path = (
    parts: readonly (string | number)[],
    ordinaryNames: boolean,
  ): (string | number)[] => {
    const retained: (string | number)[] = [];
    for (const part of parts) {
      if (typeof part !== "string") {
        retained.push(part);
      } else if (!ordinaryNames && part.startsWith("/")) {
        const pointer = redactSensitivePointer(part, text);
        retained.push(pointer);
        if (pointer !== part) break;
      } else {
        if (text(part) !== part) break;
        retained.push(part);
      }
    }
    return retained;
  };
  const diagnostics = (
    value: Readonly<Record<string, JsonValue>>,
  ): Record<string, JsonValue> =>
    Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => text(key) === key)
        .map(([key, item]) => [key, visit(item)]),
    );
  const visit = (value: JsonValue): JsonValue => {
    const snapshot = excludeSnapshotIdentity(value, text);
    if (snapshot !== undefined) return snapshot;
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(visit);
    if (typeof value === "object" && value !== null) return diagnostics(value);
    return value;
  };
  const issueProjection = (issue: AnalysisInputIssue): AnalysisInputIssue => ({
    ...issue,
    // Unknown arguments are literal names, not producer JSON pointers.
    path: path(issue.path, issue.reason === "unknown_argument"),
    ...(issue.message === undefined ? {} : { message: text(issue.message) }),
    ...(issue.expected === undefined
      ? {}
      : { expected: visit(issue.expected) }),
    ...(issue.observed === undefined
      ? {}
      : { observed: visit(issue.observed) }),
  });
  const guidance = error.continuingCallerGuidance;
  const context = {
    cause: error,
    ...(error.selectorRecovery === undefined
      ? {}
      : {
          selectorRecovery: redactSelectorRecovery(
            error.selectorRecovery,
            text,
          ),
        }),
    ...(error.limit === undefined ? {} : { limit: error.limit }),

    ...(error.related === undefined ? {} : { related: error.related }),
    ...(guidance === undefined
      ? {}
      : {
          continuingCallerGuidance: {
            ...(guidance.selectorRecovery === undefined
              ? {}
              : {
                  selectorRecovery: redactSelectorRecovery(
                    guidance.selectorRecovery,
                    text,
                  ),
                }),
            ...(guidance.userMessage === undefined
              ? {}
              : { userMessage: text(guidance.userMessage) }),
            ...(guidance.remediationAction === undefined
              ? {}
              : { remediationAction: text(guidance.remediationAction) }),
          },
        }),
    ...(error.cleanupPrimary === undefined
      ? {}
      : {
          cleanupPrimary: redactSensitiveFailure(error.cleanupPrimary, text),
        }),
    ...(error.diagnostics === undefined
      ? {}
      : { diagnostics: diagnostics(error.diagnostics) }),
    ...(error.invocationDiagnostics === undefined
      ? {}
      : { invocationDiagnostics: diagnostics(error.invocationDiagnostics) }),
    ...(error.capturedOutput === undefined
      ? {}
      : {
          capturedOutput: {
            ...error.capturedOutput,
            stdout: text(error.capturedOutput.stdout),
            stderr: text(error.capturedOutput.stderr),
          },
        }),
    ...(error.cleanup === undefined
      ? {}
      : {
          cleanup: {
            reason: text(error.cleanup.reason),
            resources: error.cleanup.resources.map(text),
          },
        }),
  };
  if (error instanceof BrowserObservationError) {
    const { limit: _ignoredLimit, ...restContext } = context;
    return new BrowserObservationError(error.operation, error.reason, {
      ...restContext,
      ...(error.deadlineRecoveryContext === undefined
        ? {}
        : { deadlineRecoveryContext: text(error.deadlineRecoveryContext) }),
      ...(error.detail === undefined ? {} : { detail: text(error.detail) }),
      ...(error.limit !== undefined
        ? { limit: error.limit }
        : error.remediationAction === undefined
          ? {}
          : { remediationAction: text(error.remediationAction) }),
    });
  }
  if (error instanceof EvidenceFileError) {
    const identity = (value: string | undefined): string | undefined =>
      value !== undefined && text(value) !== value ? undefined : value;
    const retainedPath = identity(error.path);
    const publishedPath = identity(error.published?.path);
    const options = {
      ...context,
      ...(error.systemCode === undefined ||
      text(error.systemCode) !== error.systemCode
        ? {}
        : { systemCode: error.systemCode }),
      ...(retainedPath === undefined ? {} : { path: retainedPath }),
      ...(error.detectedKind === undefined
        ? {}
        : { detectedKind: error.detectedKind }),
      ...(error.userMessage === undefined
        ? {}
        : { userMessage: text(error.userMessage) }),
      ...(error.published === undefined
        ? {}
        : {
            published: {
              bytes: error.published.bytes,
              ...(publishedPath === undefined ? {} : { path: publishedPath }),
            },
          }),
      ...(error.contentIssues === undefined
        ? {}
        : { contentIssues: error.contentIssues.map(issueProjection) }),
    };
    return error.fileFailure.reason === "hardlink-publication-refused"
      ? new EvidenceFileError("write", error.fileFailure.reason, {
          ...options,
          recovery: hardlinkPublicationRecovery(
            error.fileFailure.recovery,
            text,
          ),
        })
      : new EvidenceFileError(
          error.operation,
          error.fileFailure.reason,
          options,
        );
  }
  if (error instanceof AnalysisCancelledError) {
    const { cause: _redacted, ...cancellationContext } = context;
    return cancelledBy(error.operation, error, {
      ...cancellationContext,
      ...(error.userMessage === undefined
        ? {}
        : { userMessage: text(error.userMessage) }),
    });
  }
  if (error instanceof AnalysisTimeoutError)
    return new AnalysisTimeoutError(error.operation, error.timeoutMs, {
      ...context,
      ...(error.userMessage === undefined
        ? {}
        : { userMessage: text(error.userMessage) }),
      ...(error.remediationAction === undefined
        ? {}
        : { remediationAction: text(error.remediationAction) }),
      ...(error.limit === undefined ? {} : { limit: error.limit }),

      ...(error.related === undefined ? {} : { related: error.related }),
    });
  if (error instanceof AnalysisAccessDeniedError)
    return new AnalysisAccessDeniedError(
      error.operation,
      text(error.path),
      error.systemCode,
      context,
    );
  if (error instanceof AnalysisArtifactChangedError)
    return new AnalysisArtifactChangedError(
      error.operation,
      text(error.path),
      text(error.reason),
      { ...context, integrityCheck: error.integrityCheck },
    );
  if (error instanceof AnalysisInputError)
    return new AnalysisInputError(
      error.operation,
      {
        ...context,
        ...inputRefusalText(error, text, visit),
      },
      error.issues.map(issueProjection),
    );
  if (error instanceof AnalysisOutputError)
    return new AnalysisOutputError(error.operation, text(error.reason), {
      ...context,
      ...(error.userMessage === undefined
        ? {}
        : { userMessage: text(error.userMessage) }),
      ...(error.remediationAction === undefined
        ? {}
        : { remediationAction: text(error.remediationAction) }),
      cleanupOnly: error.cleanupOnly,
    });
  if (error instanceof AnalysisCapabilityUnavailableError)
    return new AnalysisCapabilityUnavailableError(
      error.providerId,
      error.operation,
      text(error.reason),
      {
        ...context,
        ...(error.userMessage === undefined
          ? {}
          : { userMessage: text(error.userMessage) }),
        ...(error.remediationAction === undefined
          ? {}
          : { remediationAction: text(error.remediationAction) }),
        ...(error.fallbackRemediationAction === undefined
          ? {}
          : {
              fallbackRemediationAction: text(error.fallbackRemediationAction),
            }),
        ...(error.siblingOperations === undefined
          ? {}
          : { siblingOperations: error.siblingOperations }),
        ...(error.siblingReasons === undefined
          ? {}
          : {
              siblingReasons: Object.fromEntries(
                Object.entries(error.siblingReasons).map(([op, msg]) => [
                  op,
                  text(msg),
                ]),
              ),
            }),
        retry: error.retry,
      },
    );
  if (error instanceof AnalysisResourceConstraintError) {
    const { limit: _ignoredLimit, ...restContext } = context;
    return new AnalysisResourceConstraintError(
      error.operation,
      error.resource,
      text(error.reason),
      error.reportedLimits === null ? null : diagnostics(error.reportedLimits),
      {
        ...restContext,
        ...resourceConstraintRecovery(error, text),

        ...(error.related === undefined ? {} : { related: error.related }),
        ...(error.requestSent === undefined
          ? {}
          : { requestSent: error.requestSent }),
      },
    );
  }
  if (error instanceof ProviderCleanupError)
    return new ProviderCleanupError(
      error.providerId,
      error.cleanupResources.map(text),
      diagnostics(error.diagnostics ?? {}),
      {
        ...context,
        operation: error.operation,
      },
    );
  if (error instanceof ProviderAdapterError)
    return new ProviderAdapterError(error.providerId, error.operation, {
      ...context,
      ...(error.userMessage === undefined
        ? {}
        : { userMessage: text(error.userMessage) }),
      ...(error.remediationAction === undefined
        ? {}
        : { remediationAction: text(error.remediationAction) }),
    });
  return error.redactOwnPresentation(text, context) ?? error;
};

const mirrorCleanup = <Value extends AnalysisError>(
  source: AnalysisError,
  redacted: Value,
  redact: (value: string) => string,
): Value =>
  withProjectedCleanupResources(redacted, source, {
    get cleanupResources(): readonly string[] {
      return source.cleanupResources.map(redact);
    },
  });
