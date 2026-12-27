import { setImmediate } from "node:timers/promises";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  cancelledBy,
  parameterFileSizeConstraint,
} from "../../domain/analysisErrorCore.js";
import { ArtifactOperationError } from "../../domain/artifactOperationError.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  PACKETLOGGER_OPERATION as operation,
  PACKETLOGGER_PROVIDER,
  type PacketLoggerArtifact,
} from "../../domain/packetLogger/packetLogger.js";
import { parsePacketLoggerSteps } from "../../domain/packetLogger/packetLoggerParser.js";
import {
  inspectPacketLoggerInputSchema,
  packetLoggerBudgetLimit,
  type InspectPacketLoggerInput,
} from "../../domain/packetLogger/packetLoggerQuery.js";
import { err, ok, type Result } from "../../domain/result.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import {
  projectStableArtifactFailure,
  readStableArtifact,
  type ArtifactResourceScope,
} from "../../resources/index.js";
import {
  callerAnalysisParameters,
  parseAnalysisInput,
} from "../AnalysisInput.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";

const readFailure = (failure: unknown, input: InspectPacketLoggerInput) =>
  classifyProviderFailure(failure, {
    providerId: PACKETLOGGER_PROVIDER.id,
    operation,
    file: {
      path: input.path,
      description: "Apple PacketLogger capture",
      fileSize: (refusal, details) =>
        parameterFileSizeConstraint(
          operation,
          refusal.message,
          packetLoggerBudgetLimit("max_file_bytes", input.max_file_bytes),
          refusal.observedBytes,
          details,
        ),
    },
    unclassified: (unrecognised, details) =>
      new ArtifactOperationError(
        operation,
        "io",
        undefined,
        "Apple PacketLogger capture read failed.",
        { ...details, cause: unrecognised },
      ),
  });

const readCapture = async (
  input: InspectPacketLoggerInput,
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
        PACKETLOGGER_PROVIDER.id,
        operation,
      ),
    );
  }
};

export const inspectPacketLoggerEvidence = async (
  rawInput: unknown,
  resources: ArtifactResourceScope,
  options: { readonly signal?: AbortSignal } = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const admitted = parseAnalysisInput(
    operation,
    rawInput,
    inspectPacketLoggerInputSchema,
    options.signal,
  );
  if (!admitted.ok) return admitted;
  const callerParameters = callerAnalysisParameters(rawInput);
  const input = admitted.value;
  const source = await readCapture(input, resources, options.signal);
  if (!source.ok) return source;
  const { bytes, sha256 } = source.value;
  const artifact: PacketLoggerArtifact = {
    path: input.path,
    sha256,
    bytes: bytes.length,
  };
  const { signal } = options;
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  const steps = parsePacketLoggerSteps(bytes, artifact, {
    offset: input.offset,
    maxRecords: input.max_records,
    connectionHandle: input.connection_handle,
    attributeHandle: input.attribute_handle,
    attOnly: input.att_only,
    maxAttPayloadBytes: input.max_att_payload_bytes,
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
  const capture = step.value;
  const evidence = createEvidence(
    { path: input.path, format: "file", sha256 },
    PACKETLOGGER_PROVIDER,
    {
      operation,
      predicateType: "rea.packetlogger-inventory",
      parameters: callerParameters(input),
      result: capture,
      confidence: "observed",
      limitations: capture.limitations,
      locations: [{ kind: "artifact-path", path: input.path }],
    },
  );
  return completeProviderEvidence(evidence, signal);
};
