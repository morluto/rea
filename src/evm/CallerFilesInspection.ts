import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisTargetFailureError } from "../domain/analysisErrorCore.js";
import type { AnalysisParameterLimit } from "../domain/analysisSettings.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { err, ok, type Result } from "../domain/result.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  artifactFileSizeConstraintFor,
  offlineArtifactFailureDialect,
} from "../providers/offlineArtifactFailure.js";
import {
  artifactFilePrimaryFacts,
  type ArtifactResourceScope,
  assertArtifactReadActive,
  completedStableArtifactObservation,
  projectStableArtifactFailure,
  readStableArtifact,
} from "../resources/index.js";
import { EvmCarrierFailure } from "./EvmBytecodeCarrier.js";

export interface CallerFile {
  readonly path: string;
  readonly field: string;
  readonly description: string;
  readonly format: string;
  readonly limit: AnalysisParameterLimit;
}

export interface CallerFileSnapshot {
  readonly bytes: Uint8Array;
  readonly identity: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  };
}

interface CallerFilesInspection {
  readonly resources: ArtifactResourceScope;
  readonly providerId: string;
  readonly operation: string;
  readonly fallbackMessage: string;
  readonly first: CallerFile;
  readonly decodeLimit?: AnalysisParameterLimit;
}

const isParseLimit = (
  failure: unknown,
): failure is ParseFailureError<"limit"> =>
  failure instanceof ParseFailureError && failure.failure.kind === "limit";

export const inspectCallerFiles = async <Report>(
  inspection: CallerFilesInspection,
  options: ExecutionOptions | undefined,
  run: (
    read: (file: CallerFile) => Promise<CallerFileSnapshot>,
  ) => Promise<Report>,
): Promise<Result<Report, AnalysisError>> => {
  const { resources, providerId, operation, fallbackMessage, decodeLimit } =
    inspection;
  let current = inspection.first;
  let observed: CallerFileSnapshot["identity"] | undefined;
  const completed: {
    readonly file: CallerFile;
    readonly identity: CallerFileSnapshot["identity"];
  }[] = [];
  const read = async (file: CallerFile): Promise<CallerFileSnapshot> => {
    if (observed !== undefined)
      completed.push({ file: current, identity: observed });
    current = file;
    observed = undefined;
    const { bytes, sha256 } = await readStableArtifact(
      file.path,
      file.limit.effective_value,
      options?.signal,
      undefined,
      resources,
    );
    observed = { path: file.path, sha256, bytes: bytes.length };
    assertArtifactReadActive(options?.signal);
    return { bytes, identity: observed };
  };
  try {
    return await resources.run(async () => ok(await run(read)));
  } catch (cause) {
    const file = current;
    const facts = artifactFilePrimaryFacts(cause);
    const primary = classifyProviderFailure(
      facts.cause,
      offlineArtifactFailureDialect(facts, {
        providerId,
        operation,
        path: file.path,
        field: file.field,
        description: file.description,
        fallbackMessage,
        recognise: (failure) => {
          if (failure instanceof EvmCarrierFailure)
            return new AnalysisTargetFailureError(operation, file.path, {
              kind: "malformed",
              format: file.format,
              detail: failure.message,
            });
          return decodeLimit !== undefined && isParseLimit(failure)
            ? parseLimitConstraint(operation, "memory", failure, {
                retryable: false,
                limit: decodeLimit,
              })
            : undefined;
        },
        fileSize: artifactFileSizeConstraintFor(
          operation,
          file.format,
          () => file.limit,
        ),
      }),
    );
    for (const { file: earlier, identity } of completed) {
      const observation = completedStableArtifactObservation(
        undefined,
        earlier.path,
        identity,
      );
      if (observation !== undefined)
        primary.retainArgumentObservation(earlier.field, observation);
    }
    return err(
      projectStableArtifactFailure(
        cause,
        primary,
        file.path,
        providerId,
        operation,
        observed,
      ),
    );
  }
};
