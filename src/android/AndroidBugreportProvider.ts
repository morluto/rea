import { ANDROID_BUGREPORT_PROVIDER_IDENTITY } from "./AndroidBugreportProviderIdentity.js";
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
  ANDROID_BUGREPORT_BUDGETS,
  ANDROID_BUGREPORT_FORMAT,
  androidBugreportBudgetLimit,
  type InspectAndroidBugreportInput,
  type AndroidBugreportBudget,
} from "../domain/android/bugreport.js";
import { err, ok } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { projectOfflineArtifactFailure } from "../providers/classifyProviderFailure.js";
import { artifactFileSizeConstraintFor } from "../providers/offlineArtifactFailure.js";
import { parseAndroidBugreport } from "./AndroidBugreportParser.js";

const OPERATION = "inspect_android_bugreport";

const bugreportFailure = (
  cause: unknown,
  input: InspectAndroidBugreportInput,
  identity?: { readonly sha256: string; readonly bytes: number },
) => {
  return projectOfflineArtifactFailure(
    cause,
    {
      providerId: ANDROID_BUGREPORT_PROVIDER_IDENTITY.id,
      operation: OPERATION,
      path: input.path,
      description: "Android bugreport",
      recognise: (failure, origin) => {
        if (isParseLimit(failure, ANDROID_BUGREPORT_FORMAT)) {
          const parameter = (
            Object.keys(ANDROID_BUGREPORT_BUDGETS) as AndroidBugreportBudget[]
          ).find((name) => name === failure.failure.limit.name);
          return parseLimitConstraint(
            OPERATION,
            failure.failure.limit.name === "max_entries" ||
              failure.failure.limit.name === "max_records"
              ? "capacity"
              : "memory",
            failure,
            {
              path: input.path,
              retryable: false,
              ...(parameter === undefined
                ? {}
                : {
                    limit: androidBugreportBudgetLimit(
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
        ANDROID_BUGREPORT_FORMAT,
        () =>
          androidBugreportBudgetLimit("max_file_bytes", input.max_file_bytes),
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

/** Portable parser over one bounded, identity-checked regular file. */
export class AndroidBugreportProvider {
  readonly identity = ANDROID_BUGREPORT_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      ANDROID_BUGREPORT_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    input: InspectAndroidBugreportInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    let identity:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return await this.#resources.run(async () =>
        withStableArtifactHandle(
          input.path,
          input.max_file_bytes,
          {
            retainBytes: () => 4,
            signal: options?.signal,
            resourceScope: this.#resources,
            onIdentity: (verified) => {
              identity = verified;
            },
          },
          async ({ prefix, size, sha256, readRange }) =>
            ok(
              await parseAndroidBugreport(
                { prefix, size, readRange },
                { path: input.path, sha256, bytes: size },
                input,
                options?.signal,
              ),
            ),
        ),
      );
    } catch (cause) {
      return err(bugreportFailure(cause, input, identity));
    }
  }
}
