import { PYTHON_WHEEL_PROVIDER_IDENTITY } from "./PythonWheelProviderIdentity.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  closeArtifactScope,
  translateArtifactFailure,
  withStableArtifactHandle,
} from "../resources/index.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { fixedCeilingConstraint } from "../domain/analysisErrorCore.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import {
  PYTHON_WHEEL_BUDGETS,
  PYTHON_WHEEL_FORMAT,
  pythonWheelBudgetLimit,
  type InspectPythonWheelInput,
  type PythonWheelBudget,
} from "../domain/python/wheel.js";
import { err, ok } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { projectOfflineArtifactFailure } from "../providers/classifyProviderFailure.js";
import { artifactFileSizeConstraintFor } from "../providers/offlineArtifactFailure.js";
import { parsePythonWheel } from "./PythonWheelParser.js";

const OPERATION = "inspect_python_wheel";

const wheelFailure = (
  cause: unknown,
  input: InspectPythonWheelInput,
  identity?: { readonly sha256: string; readonly bytes: number },
) => {
  return projectOfflineArtifactFailure(
    cause,
    {
      providerId: PYTHON_WHEEL_PROVIDER_IDENTITY.id,
      operation: OPERATION,
      path: input.path,
      description: "Python wheel",
      recognise: (failure, origin) => {
        if (isParseLimit(failure, PYTHON_WHEEL_FORMAT)) {
          const parameter = (
            Object.keys(PYTHON_WHEEL_BUDGETS) as PythonWheelBudget[]
          ).find((name) => name === failure.failure.limit.name);
          return parseLimitConstraint(
            OPERATION,
            failure.failure.limit.name === "max_entries"
              ? "capacity"
              : "memory",
            failure,
            {
              path: input.path,
              retryable: false,
              ...(parameter === undefined
                ? { limit: undefined }
                : {
                    limit: pythonWheelBudgetLimit(
                      parameter,
                      failure.failure.limit.maximum,
                      failure.failure.limit.required,
                    ),
                  }),
            },
          );
        }
        if (
          origin === "owned-or-classified" &&
          failure instanceof ArtifactReaderFailure
        ) {
          if (
            failure.reason === "limit" &&
            failure.fixedAllowance !== undefined
          )
            return fixedCeilingConstraint(
              OPERATION,
              failure.boundary ?? "memory",
              failure.message,
              failure.fixedAllowance,
              { cause: failure },
            );
          if (failure.reason === "limit" && failure.boundary === "file-size")
            return undefined;
          if (
            failure.reason !== "path" &&
            failure.reason !== "integrity" &&
            failure.reason !== "cancelled"
          )
            return translateArtifactFailure(OPERATION, input.path, failure);
        }
        return undefined;
      },
      fileSize: artifactFileSizeConstraintFor(
        OPERATION,
        PYTHON_WHEEL_FORMAT,
        () => pythonWheelBudgetLimit("max_file_bytes", input.max_file_bytes),
      ),
      unclassified: (failure) =>
        new ArtifactOperationError(
          OPERATION,
          "io",
          undefined,
          errorMessage(failure),
          { cause: failure },
        ),
    },
    identity,
  );
};

export class PythonWheelProvider {
  readonly identity = PYTHON_WHEEL_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      PYTHON_WHEEL_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    input: InspectPythonWheelInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    const signal = options?.signal;
    let identity:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return await this.#resources.run(
        async () =>
          withStableArtifactHandle(
            input.path,
            input.max_file_bytes,
            {
              retainBytes: () => 4,
              signal,
              resourceScope: this.#resources,
              onIdentity: (verified) => {
                identity = verified;
              },
            },
            async ({ prefix, size, sha256, readRange }) =>
              ok(
                await parsePythonWheel(
                  { prefix, size, readRange },
                  { path: input.path, sha256, bytes: size },
                  input,
                  signal,
                ),
              ),
          ),
        signal,
      );
    } catch (cause) {
      return err(wheelFailure(cause, input, identity));
    }
  }
}
