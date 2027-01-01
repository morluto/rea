import { isAbsolute } from "node:path";
import { constants } from "node:buffer";
import { parse as parseToml } from "smol-toml";
import {
  ArtifactReaderFailure,
  type ArtifactResourceScope,
  artifactReaderTargetFailure,
  projectStableArtifactFailure,
  readStableArtifact,
  stableArtifactInputOptions,
} from "../../resources/index.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisAccessDeniedError,
  AnalysisInputError,
  cancelledBy,
  parameterFileSizeConstraint,
  AnalysisTargetFailureError,
} from "../../domain/analysisErrorCore.js";
import { ArtifactOperationError } from "../../domain/artifactOperationError.js";
import { strictUtf8Decoder } from "../../domain/strictUtf8.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import {
  CARGO_MANIFEST_BUDGETS,
  CARGO_MANIFEST_OPERATION as operation,
  CARGO_MANIFEST_PROVIDER,
  cargoManifestBudgetLimit,
  type CargoManifest,
  type CargoManifestArtifact,
} from "../../domain/cargoManifest/cargoManifest.js";
import {
  inspectCargoManifestInputSchema,
  type InspectCargoManifestInput,
} from "../../domain/cargoManifest/cargoManifestQuery.js";
import { parseCargoManifestSteps } from "../../domain/cargoManifest/parseCargoManifest.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import { err, ok, type Result } from "../../domain/result.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import {
  callerAnalysisParameters,
  parseAnalysisInput,
} from "../AnalysisInput.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";

const inputFailure = (message: string, cause?: unknown) =>
  new AnalysisInputError(operation, stableArtifactInputOptions(cause), [
    { path: ["path"], reason: "invalid_format", message },
  ]);

const manifestTargetFailure = (path: string, detail: string) =>
  new AnalysisTargetFailureError(operation, path, {
    format: "cargo-manifest",
    kind: "malformed",
    detail,
  });

const UTF8 = strictUtf8Decoder("preserve");
const CARGO_INVENTORY_YIELD_INTERVAL = 128;

const decodeManifest = (
  bytes: Buffer,
  path: string,
): Result<unknown, AnalysisError> => {
  if (bytes.includes(0))
    return err(
      inputFailure(
        "Manifest bytes contain a NUL byte, so the file is not TOML text.",
      ),
    );
  let text: string;
  try {
    text = UTF8.decode(bytes);
  } catch (cause: unknown) {
    return err(
      inputFailure(`Manifest at ${path} is not valid UTF-8 TOML text.`, cause),
    );
  }
  if (text.length > constants.MAX_STRING_LENGTH)
    return err(
      inputFailure(
        `Manifest at ${path} exceeds the maximum in-memory string length.`,
      ),
    );
  try {
    return ok(parseToml(text));
  } catch {
    return err(manifestTargetFailure(path, "Manifest is not valid TOML."));
  }
};

const manifestReadRefusal = (cause: unknown, path: string) =>
  cause instanceof Error &&
  "code" in cause &&
  (cause.code === "EACCES" || cause.code === "EPERM")
    ? new AnalysisAccessDeniedError(operation, path, cause.code, { cause })
    : new ArtifactOperationError(
        operation,
        "io",
        undefined,
        "Manifest read failed.",
        { cause },
      );

const readManifest = async (
  input: InspectCargoManifestInput,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<Result<{ bytes: Buffer; sha256: string }, AnalysisError>> => {
  try {
    const source = await resources.run(
      () =>
        readStableArtifact(
          input.path,
          input.max_file_bytes,
          signal,
          undefined,
          resources,
        ),
      signal,
    );
    return ok(source);
  } catch (failure: unknown) {
    const primary = classifyProviderFailure(failure, {
      providerId: CARGO_MANIFEST_PROVIDER.id,
      operation,
      recognise: (cause) =>
        cause instanceof ArtifactReaderFailure && cause.reason === "path"
          ? inputFailure(cause.message, cause)
          : artifactReaderTargetFailure(operation, input.path, cause),
      file: {
        path: input.path,
        description: "Cargo manifest",
        fileSize: (cause, details) =>
          parameterFileSizeConstraint(
            operation,
            cause.message,
            cargoManifestBudgetLimit("max_file_bytes", input.max_file_bytes),
            cause.observedBytes,
            {
              ...details,
              cause,
              reportedLimitContext: {
                maximum_file_bytes:
                  CARGO_MANIFEST_BUDGETS.max_file_bytes.maximum,
              },
            },
          ),
      },
      unclassified: (cause) => manifestReadRefusal(cause, input.path),
    });
    return err(
      projectStableArtifactFailure(
        failure,
        primary,
        input.path,
        CARGO_MANIFEST_PROVIDER.id,
        operation,
      ),
    );
  }
};

export interface CargoManifestInspection {
  readonly evidence: Evidence;
  readonly observation: CargoManifest["artifact"];
}

const completeCargoInventory = async (
  steps: ReturnType<typeof parseCargoManifestSteps>,
  signal: AbortSignal | undefined,
): Promise<Result<CargoManifest, AnalysisError>> => {
  let examined = 0;
  try {
    for (;;) {
      if (signal?.aborted) return err(cancelledBy(operation, signal));
      const step = steps.next();
      if (step.done) return step.value;
      if (
        signal !== undefined &&
        ++examined % CARGO_INVENTORY_YIELD_INTERVAL === 0
      )
        await dispatchQueuedInterrupts();
    }
  } finally {
    steps.return(undefined as never);
  }
};

export const inspectCargoManifestEvidence = async (
  rawInput: unknown,
  resources: ArtifactResourceScope,
  options: { readonly signal?: AbortSignal } = {},
): Promise<Result<CargoManifestInspection, AnalysisError>> => {
  const admitted = parseAnalysisInput(
    operation,
    rawInput,
    inspectCargoManifestInputSchema,
    options.signal,
  );
  if (!admitted.ok) return admitted;
  const input = admitted.value;
  const selectedParameters = callerAnalysisParameters(rawInput);
  if (!isAbsolute(input.path))
    return err(
      inputFailure("Expected an absolute filesystem path on this host."),
    );
  const source = await readManifest(input, resources, options.signal);
  if (!source.ok) return source;
  const { bytes, sha256 } = source.value;
  const retain = <T>(result: Result<T, AnalysisError>) => {
    if (!result.ok)
      result.error.retainPartialObservation({
        kind: "file-snapshot-hash",
        path: input.path,
        sha256,
        bytes: bytes.length,
      });
    return result;
  };
  const signal = options.signal;
  if (signal?.aborted) return retain(err(cancelledBy(operation, signal)));
  const document = retain(decodeManifest(bytes, input.path));
  if (!document.ok) return document;
  const artifact: CargoManifestArtifact = {
    path: input.path,
    sha256,
    bytes: bytes.length,
  };
  const parsed = retain(
    await completeCargoInventory(
      parseCargoManifestSteps(document.value, artifact, input.max_fact_bytes),
      signal,
    ),
  );
  if (!parsed.ok) return parsed;
  const result = parsed.value;
  const evidence = await completeProviderEvidence(
    createEvidence(
      { path: input.path, format: "file", sha256 },
      CARGO_MANIFEST_PROVIDER,
      {
        operation,
        predicateType: "rea.cargo-manifest-inventory",
        parameters: selectedParameters({
          path: input.path,
          format: input.format,
          max_file_bytes: input.max_file_bytes,
          max_fact_bytes: input.max_fact_bytes,
        }),
        result,
        confidence: "observed",
        limitations: result.limitations,
        locations: [{ kind: "artifact-path", path: input.path }],
      },
    ),
    signal,
  );
  return evidence.ok
    ? ok({ evidence: evidence.value, observation: artifact })
    : evidence;
};
