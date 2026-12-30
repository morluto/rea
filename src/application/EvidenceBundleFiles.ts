import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { EvidenceBundleExportReceipt } from "../domain/investigationLifecycle.js";
import { jsonValueValidationIssue } from "../domain/jsonValue.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  requireAuthenticationHeadroom,
  requireAuthenticationHeadroomSteps,
} from "./JsonAuthenticationHeadroom.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";

import { describeValidationFailure } from "../domain/validationFailure.js";
import {
  safeParseEvidenceBundle,
  safeParseOwnedEvidenceBundleSteps,
  isImmutableEvidenceBundle,
  type EvidenceBundle,
} from "../domain/evidenceBundle.js";
import {
  EvidenceFileError,
  EvidenceIntegrityError,
  type PublishedEvidenceFile,
  type EvidencePublicationRecovery,
} from "../domain/evidenceErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  AnalysisCancelledError,
  type AnalysisResourceConstraintError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { safeParseProcessCapture } from "../domain/process/processCaptureParsing.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import {
  bufferedJsonParts,
  canonicalJsonParts,
} from "../domain/jsonSerialization.js";
import {
  evidenceFileEnvelopeKind,
  snapshotWrongEvidenceKind,
} from "./EvidenceFileEnvelope.js";
import { readJsonFile } from "./JsonFiles.js";
import { readAnalysisSnapshot } from "./binary/AnalysisSnapshotFiles.js";
import {
  writeTextParts,
  type ArtifactResourceScope,
  type TextFileOverwrite,
} from "../resources/index.js";

type EvidenceBundleFileFailure =
  | EvidenceFileError
  | EvidenceIntegrityError
  | AnalysisResourceConstraintError
  | AnalysisCancelledError;

const BUNDLE_PAYLOAD_CHECKPOINT_RECORDS = 1_024;

export const evidenceBundleExportReceipt = (
  bundle: EvidenceBundle,
  published: PublishedEvidenceFile,
): EvidenceBundleExportReceipt => ({
  path: published.path,
  bytes: published.bytes,
  records: bundle.records.length,
  unknowns: bundle.unknowns.length,
});

export const evidenceBundleExportResult = <Failure>(
  bundle: EvidenceBundle,
  written: Result<PublishedEvidenceFile, Failure>,
): Result<EvidenceBundleExportReceipt, Failure> =>
  written.ok ? ok(evidenceBundleExportReceipt(bundle, written.value)) : written;

export const readEvidenceBundle = (
  path: string,
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
  operation = "import_evidence_bundle",
): Promise<Result<EvidenceBundle, EvidenceBundleFileFailure>> =>
  readBundle(path, false, signal, resources, operation);

export const readImmutableEvidenceBundle = (
  path: string,
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
  operation = "import_evidence_bundle",
): Promise<Result<EvidenceBundle, EvidenceBundleFileFailure>> =>
  readBundle(path, true, signal, resources, operation);

export const readEvidenceImport = async (
  path: string,
  options: { readonly snapshot: boolean; readonly immutable?: true },
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
): Promise<Result<EvidenceBundle, EvidenceBundleFileFailure>> => {
  const operation = "import_evidence_bundle";
  if (!options.snapshot)
    return readBundle(
      path,
      options.immutable === true,
      signal,
      resources,
      operation,
    );
  const loaded = await readAnalysisSnapshot(path, signal, resources, operation);
  if (!loaded.ok) return loaded;
  return validateBundlePayloads(
    loaded.value.evidence_bundle,
    path,
    operation,
    signal,
  );
};

export const readComparisonEvidenceBundles = async (
  leftPath: string,
  rightPath: string,
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
  operation = "compare_bundles",
): Promise<
  Result<
    { readonly left: EvidenceBundle; readonly right: EvidenceBundle },
    AnalysisError
  >
> => {
  const [left, right] = await Promise.all([
    readImmutableEvidenceBundle(leftPath, signal, resources, operation),
    readImmutableEvidenceBundle(rightPath, signal, resources, operation),
  ]);
  if (!left.ok) {
    if (!right.ok && right.error.cleanupIncomplete)
      return err(
        analysisErrorWithCleanupDependencies(
          left.error,
          right.error,
          operation,
        ),
      );
    return left;
  }
  if (!right.ok) return right;
  return ok({ left: left.value, right: right.value });
};

const readBundle = async (
  path: string,
  immutable: boolean,
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
  operation = "import_evidence_bundle",
): Promise<Result<EvidenceBundle, EvidenceBundleFileFailure>> => {
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  const loaded = await readJsonFile(path, signal, resources, operation);
  if (!loaded.ok) return loaded;
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  if (evidenceFileEnvelopeKind(loaded.value) === "analysis-snapshot")
    return err(snapshotWrongEvidenceKind(path, operation, "bundle"));
  return authenticateOwnedEvidenceBundleValue(loaded.value, path, {
    operation,
    immutable,
    signal,
  });
};

export const authenticateOwnedEvidenceBundleValue = async (
  value: unknown,
  path: string,
  options: {
    readonly operation: string;
    readonly immutable?: boolean;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<Result<EvidenceBundle, EvidenceBundleFileFailure>> => {
  const { operation, signal } = options;
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  const steps = prepareOwnedEvidenceBundleSteps(
    value,
    absoluteCallerPath(path),
    operation,
    options.immutable === true,
    signal !== undefined,
  );
  try {
    let step = steps.next();
    while (!step.done) {
      await dispatchQueuedInterrupts();
      if (signal?.aborted) return err(cancelledBy(operation, signal));
      step = steps.next();
    }
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    const parsed = step.value;
    return parsed.ok
      ? await validateBundlePayloads(parsed.value, path, operation, signal)
      : parsed;
  } finally {
    steps.return(undefined as never);
  }
};

function* prepareOwnedEvidenceBundleSteps(
  value: unknown,
  path: string,
  operation: string,
  immutable: boolean,
  cooperative: boolean,
): Generator<void, Result<EvidenceBundle, EvidenceBundleFileFailure>> {
  const headroom = yield* requireAuthenticationHeadroomSteps(
    value,
    {
      operation,
      path,
      description:
        "Insufficient heap headroom to authenticate the Evidence bundle",
    },
    cooperative,
  );
  if (!headroom.ok) return headroom;
  const parsed = yield* safeParseOwnedEvidenceBundleSteps(
    value,
    immutable,
    cooperative,
  );
  if (parsed.ok) return parsed;
  const failure = parsed.error;
  if (failure.kind === "single-record")
    return err(
      new EvidenceFileError("read", "wrong-kind", {
        path,
        cause: failure.cause,
        detectedKind: "evidence-record",
        userMessage: failure.message,
      }),
    );
  return err(
    new EvidenceIntegrityError("Evidence bundle validation failed", {
      cause: failure.cause,
      userMessage: failure.message,
    }),
  );
}

const validateBundlePayloads = async (
  bundle: EvidenceBundle,
  path: string,
  operation: string,
  signal: AbortSignal | undefined,
): Promise<
  Result<
    EvidenceBundle,
    | EvidenceIntegrityError
    | AnalysisResourceConstraintError
    | AnalysisCancelledError
  >
> => {
  for (const [index, record] of bundle.records.entries()) {
    const processCapture = record.predicate_type === "rea.process-capture";
    if (
      signal !== undefined &&
      (processCapture ||
        (index > 0 && index % BUNDLE_PAYLOAD_CHECKPOINT_RECORDS === 0))
    ) {
      await dispatchQueuedInterrupts();
      if (signal.aborted) return err(cancelledBy(operation, signal));
    }
    if (!processCapture) continue;
    const headroom = requireAuthenticationHeadroom(record.normalized_result, {
      operation,
      path: absoluteCallerPath(path),
      description: `Insufficient heap headroom to validate process capture ${record.evidence_id} in the Evidence bundle`,
    });
    if (!headroom.ok) return headroom;
    const parsedCapture = safeParseProcessCapture(record.normalized_result);
    if (!parsedCapture.success) {
      return err(
        new EvidenceIntegrityError("Evidence bundle validation failed", {
          cause: parsedCapture.error,
          userMessage: `Process capture record ${record.evidence_id} has an invalid normalized_result (${describeValidationFailure(parsedCapture.error)}). Recreate or re-export the bundle, then try again.`,
        }),
      );
    }
  }
  return signal?.aborted ? err(cancelledBy(operation, signal)) : ok(bundle);
};

export const writeEvidenceBundle = async (
  bundle: EvidenceBundle,
  path: string,
  overwrite: TextFileOverwrite,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
  operation = "export_evidence_bundle",
  recovery?: EvidencePublicationRecovery,
): Promise<
  Result<
    { readonly path: string; readonly bytes: number },
    EvidenceBundleFileFailure
  >
> => {
  if (signal?.aborted === true) return err(cancelledBy(operation, signal));
  if (!isImmutableEvidenceBundle(bundle)) {
    const issue = jsonValueValidationIssue(bundle);
    if (issue !== undefined)
      return err(
        new EvidenceIntegrityError("Evidence checkpoint is not ordinary JSON", {
          userMessage: issue,
        }),
      );
    const headroom = requireAuthenticationHeadroom(bundle, {
      operation,
      path: absoluteCallerPath(path),
      description:
        "Insufficient heap headroom to authenticate the Evidence checkpoint",
    });
    if (!headroom.ok) return headroom;
  }
  const checked = safeParseEvidenceBundle(bundle);
  if (!checked.ok) {
    return err(
      new EvidenceIntegrityError("Evidence bundle validation failed", {
        cause: checked.error.cause,
      }),
    );
  }
  const validated = await validateBundlePayloads(
    checked.value,
    path,
    operation,
    signal,
  );
  if (!validated.ok) return validated;
  return writeTextParts(
    bufferedJsonParts(canonicalJsonParts(validated.value)),
    path,
    overwrite,
    resources,
    signal === undefined ? undefined : { signal, operation },
    recovery,
  );
};
