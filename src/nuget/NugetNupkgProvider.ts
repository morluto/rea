import { NUGET_NUPKG_PROVIDER_IDENTITY } from "./NugetNupkgProviderIdentity.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  closeArtifactResources,
  projectStableArtifactFailure,
  translateArtifactFailure,
  withStableArtifactHandle,
  selectedFileRequirement,
} from "../resources/index.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { fixedCeilingConstraint } from "../domain/analysisErrorCore.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import {
  NUGET_NUPKG_BUDGETS,
  NUGET_NUPKG_FORMAT,
  nugetNupkgBudgetLimit,
  type InspectNugetNupkgInput,
  type NugetNupkgBudget,
} from "../domain/nuget/nupkg.js";
import { err, ok } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../providers/offlineArtifactFailure.js";
import { xmlElementDepthConstraint } from "../domain/xmlDocument.js";
import { parseNugetNupkg } from "./NugetNupkgParser.js";

const OPERATION = "inspect_nuget_nupkg";

/**
 * The typed limit of an exhausted per-call budget, so the shared refusal
 * owner states the recovery. An early-stop read measures only a lower bound
 * of the requirement, so it is reported as `required_value` only when even
 * that bound exceeds the control's maximum: raising the budget cannot help.
 */
const budgetRecovery = (
  parameter: NugetNupkgBudget,
  selected: number,
  required?: number | bigint,
) => ({
  limit: {
    ...nugetNupkgBudgetLimit(parameter, selected),
    ...(typeof required === "number" &&
    required > NUGET_NUPKG_BUDGETS[parameter].maximum
      ? { required_value: required }
      : {}),
  },
});

const nupkgFailure = (
  cause: unknown,
  input: InspectNugetNupkgInput,
  identity?: { readonly sha256: string; readonly bytes: number },
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: NUGET_NUPKG_PROVIDER_IDENTITY.id,
      operation: OPERATION,
      path: input.path,
      description: "NuGet package",
      recognise: (failure, origin) => {
        const depth = xmlElementDepthConstraint(OPERATION, input.path, failure);
        if (depth !== undefined) return depth;
        if (isParseLimit(failure, NUGET_NUPKG_FORMAT)) {
          const parameter = (
            Object.keys(NUGET_NUPKG_BUDGETS) as NugetNupkgBudget[]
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
                : budgetRecovery(
                    parameter,
                    failure.failure.limit.maximum,
                    failure.failure.limit.required,
                  )),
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
      fileSize: (failure) =>
        parseLimitConstraint(
          OPERATION,
          "file-size",
          decodeLimit(
            NUGET_NUPKG_FORMAT,
            failure.message,
            { name: "max_file_bytes", maximum: input.max_file_bytes },
            { cause: failure },
          ),
          {
            retryable: false,
            limit: {
              ...nugetNupkgBudgetLimit("max_file_bytes", input.max_file_bytes),
              ...selectedFileRequirement(failure),
            },
          },
        ),
      unclassified: (failure) =>
        new ArtifactOperationError(
          OPERATION,
          "io",
          undefined,
          errorMessage(failure),
          { cause: failure },
        ),
    }),
  );
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    NUGET_NUPKG_PROVIDER_IDENTITY.id,
    OPERATION,
    identity,
  );
};

/** Portable parser over one bounded, identity-checked regular file. */
export class NugetNupkgProvider {
  readonly identity = NUGET_NUPKG_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      NUGET_NUPKG_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    input: InspectNugetNupkgInput,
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
              await parseNugetNupkg(
                { prefix, size, readRange },
                { path: input.path, sha256, bytes: size },
                input,
                options?.signal,
              ),
            ),
        ),
      );
    } catch (cause) {
      return err(nupkgFailure(cause, input, identity));
    }
  }
}
