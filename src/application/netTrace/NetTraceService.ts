import { setImmediate } from "node:timers/promises";
import {
  projectStableArtifactFailure,
  readStableArtifact,
  type ArtifactResourceScope,
} from "../../resources/index.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  cancelledBy,
  parameterFileSizeConstraint,
} from "../../domain/analysisErrorCore.js";
import { ArtifactOperationError } from "../../domain/artifactOperationError.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  NETTRACE_OPERATION as operation,
  NETTRACE_PROVIDER,
  type NetTraceArtifact,
} from "../../domain/netTrace/netTrace.js";
import {
  netTraceBudgetLimit,
  inspectNetTraceInputSchema,
  type InspectNetTraceInput,
} from "../../domain/netTrace/netTraceQuery.js";
import { parseNetTraceSteps } from "../../domain/netTrace/parseNetTrace.js";
import { err, ok, type Result } from "../../domain/result.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import {
  callerAnalysisParameters,
  parseAnalysisInput,
} from "../AnalysisInput.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";

const readFailure = (failure: unknown, input: InspectNetTraceInput) =>
  classifyProviderFailure(failure, {
    providerId: NETTRACE_PROVIDER.id,
    operation,
    file: {
      path: input.path,
      description: ".NET trace",
      fileSize: (refusal, details) =>
        parameterFileSizeConstraint(
          operation,
          refusal.message,
          netTraceBudgetLimit("max_file_bytes", input.max_file_bytes),
          refusal.observedBytes,
          details,
        ),
    },
    unclassified: (unrecognised, details) =>
      new ArtifactOperationError(
        operation,
        "io",
        undefined,
        ".NET trace read failed.",
        { ...details, cause: unrecognised },
      ),
  });

const readTrace = async (
  input: InspectNetTraceInput,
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
    return err(
      projectStableArtifactFailure(
        failure,
        readFailure(failure, input),
        input.path,
        NETTRACE_PROVIDER.id,
        operation,
      ),
    );
  }
};

export const inspectNetTraceEvidence = async (
  rawInput: unknown,
  resources: ArtifactResourceScope,
  options: { readonly signal?: AbortSignal } = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const admitted = parseAnalysisInput(
    operation,
    rawInput,
    inspectNetTraceInputSchema,
    options.signal,
  );
  if (!admitted.ok) return admitted;
  const callerParameters = callerAnalysisParameters(rawInput);
  const input = admitted.value;
  const source = await readTrace(input, resources, options.signal);
  if (!source.ok) return source;
  const { bytes, sha256 } = source.value;
  const artifact: NetTraceArtifact = {
    path: input.path,
    sha256,
    bytes: bytes.length,
  };
  const { signal } = options;
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  const steps = parseNetTraceSteps(bytes, artifact, {
    offset: input.offset,
    maxEvents: input.max_events,
    exceptionPayloadBytes: input.max_exception_payload_bytes,
  });
  let step = steps.next();
  while (!step.done) {
    await setImmediate();
    if (signal?.aborted) {
      steps.return(undefined as never);
      return err(cancelledBy(operation, signal));
    }
    step = steps.next();
  }
  const trace = step.value;
  const evidence = createEvidence(
    { path: input.path, format: "file", sha256 },
    NETTRACE_PROVIDER,
    {
      operation,
      predicateType: "rea.nettrace-inventory",
      parameters: callerParameters(input),
      result: trace,
      confidence: "observed",
      limitations: trace.limitations,
      locations: [{ kind: "artifact-path", path: input.path }],
    },
  );
  return completeProviderEvidence(evidence, signal);
};
