import { TV_PACKAGE_PROVIDER_IDENTITY } from "./TvPackageProviderIdentity.js";
import { inspectScopedBufferedArtifact } from "../providers/inspectBufferedArtifact.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  bindArtifactFileCleanup,
  completedStableArtifactObservation,
  closeArtifactScope,
  projectOwnedArtifactInputFailure,
  selectedFileRequirement,
  translateArtifactFailure,
  type StableArtifactSnapshot,
} from "../resources/index.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../providers/classifyProviderFailure.js";
import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
import {
  projectZstandardFrameAllowance,
  zstandardFrameAllowanceCause,
} from "../domain/compression/zstandardFrameAllowance.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  isParseLimit,
  parseFailureAnalysisError,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { xmlElementDepthConstraint } from "../domain/xmlDocument.js";
import {
  cancelledBy,
  fixedCeilingConstraint,
} from "../domain/analysisErrorCore.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import {
  TIZEN_PACKAGE_FORMAT,
  TV_PACKAGE_BUDGETS,
  WEBOS_PACKAGE_FORMAT,
  tvPackageBudgetLimit,
  webosPackageSchema,
  tizenPackageSchema,
  type TizenPackage,
  type WebosPackage,
  type InspectTizenPackageInput,
  type InspectWebosPackageInput,
  type TvPackageBudget,
} from "../domain/tvPackage/tvPackage.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { parseTizenPackage } from "./TizenPackageParser.js";
import { parseWebosPackage } from "./WebosPackageParser.js";

type TvOperation = "inspect_tizen_package" | "inspect_webos_package";

const tvFileSizeFailure = (
  operation: TvOperation,
  format: string,
  cause: ArtifactReaderFailure,
  details: AnalysisErrorOptions,
  input: { readonly max_file_bytes: number },
) =>
  parseLimitConstraint(
    operation,
    "file-size",
    decodeLimit(
      format,
      cause.message,
      { name: "max_file_bytes", maximum: input.max_file_bytes },
      { cause },
    ),
    {
      ...details,
      retryable: false,
      limit: {
        ...tvPackageBudgetLimit("max_file_bytes", input.max_file_bytes),
        ...selectedFileRequirement(cause),
      },
    },
  );

const tvFailureDialect = (
  operation: TvOperation,
  format: string,
  description: string,
  input: InspectTizenPackageInput | InspectWebosPackageInput,
): ProviderFailureDialect => ({
  providerId: TV_PACKAGE_PROVIDER_IDENTITY.id,
  operation,
  file: {
    path: input.path,
    description,
    retainCompletedIdentity: true,
    fileSize: (cause, details) =>
      tvFileSizeFailure(operation, format, cause, details, input),
  },
  recognise: (raw, details) => {
    const facts = artifactFilePrimaryFacts(raw);
    const { cause, origin } = facts;
    const frames = zstandardFrameAllowanceCause(cause);
    if (frames !== undefined)
      return projectZstandardFrameAllowance(operation, frames);
    const depth = xmlElementDepthConstraint(operation, input.path, cause);
    if (depth !== undefined) return depth;
    if (isParseLimit(cause, format)) {
      if (cause.failure.limit.name === "decoded_tar_bytes") {
        return parseLimitConstraint(operation, "memory", cause, {
          path: input.path,
          ...fixedAllowanceOptions(
            "The webOS decoded tar byte ceiling",
            "parser",
            { limit: cause.failure.limit.maximum, unit: "bytes" },
          ),
        });
      }
      if (cause.failure.limit.name === "max_expansion_bytes") {
        return parseLimitConstraint(operation, "memory", cause, {
          path: input.path,
          ...fixedAllowanceOptions(
            `The ${String(cause.failure.limit.maximum)}-byte derived package expansion allowance`,
            "parser",
            { limit: cause.failure.limit.maximum, unit: "bytes" },
          ),
        });
      }
      if (cause.failure.limit.name === "tar_extension_headers") {
        return parseLimitConstraint(operation, "capacity", cause, {
          path: input.path,
          ...fixedAllowanceOptions(
            "The tar extension header allowance",
            "parser",
            {
              limit: cause.failure.limit.maximum,
              unit: "headers",
            },
          ),
        });
      }
      if (cause.failure.limit.name === "xz_dictionary_bytes") {
        return parseLimitConstraint(operation, "memory", cause, {
          path: input.path,
          ...fixedAllowanceOptions(
            "The XZ LZMA2 dictionary allowance",
            "parser",
            {
              limit: cause.failure.limit.maximum,
              unit: "bytes",
            },
          ),
        });
      }
      const parameter = (
        Object.keys(TV_PACKAGE_BUDGETS) as TvPackageBudget[]
      ).find((name) => name === cause.failure.limit.name);
      if (parameter === undefined)
        return parseLimitConstraint(
          operation,
          cause.failure.limit.name === "max_entries" ? "capacity" : "memory",
          cause,
          { path: input.path, retryable: false },
        );
      return parseLimitConstraint(
        operation,
        cause.failure.limit.name === "max_entries" ? "capacity" : "memory",
        cause,
        {
          path: input.path,
          retryable: false,
          limit: {
            ...tvPackageBudgetLimit(parameter, cause.failure.limit.maximum),
            ...(typeof cause.failure.limit.required === "number"
              ? { required_value: cause.failure.limit.required }
              : {}),
          },
        },
      );
    }
    const formatFailure = parseFailureAnalysisError(
      operation,
      input.path,
      cause,
    );
    if (formatFailure !== undefined) return formatFailure;
    if (
      origin !== "owned-or-classified" ||
      !(cause instanceof ArtifactReaderFailure)
    ) {
      return undefined;
    }
    if (cause.reason === "limit" && cause.fixedAllowance !== undefined) {
      return fixedCeilingConstraint(
        operation,
        cause.boundary ?? "memory",
        cause.message,
        cause.fixedAllowance,
        { ...details, cause },
      );
    }
    if (cause.reason === "path") return undefined;
    return projectOwnedArtifactInputFailure(facts, operation, input.path);
  },
  readCleanup: (read, primary) => {
    const cleanup = new ProviderCleanupError(
      TV_PACKAGE_PROVIDER_IDENTITY.id,
      read.cleanup.resources,
      { reason: read.cleanup.reason },
      { cause: read, operation },
    );
    const error =
      primary === undefined
        ? cleanup
        : analysisErrorWithCleanupFailure(primary, cleanup, operation);
    bindArtifactFileCleanup(read, error);
    return error;
  },
  unclassified: (raw, details) => {
    const { cause, origin } = artifactFilePrimaryFacts(raw);
    return origin === "owned-or-classified" &&
      cause instanceof ArtifactReaderFailure
      ? translateArtifactFailure(operation, input.path, cause)
      : new ArtifactOperationError(
          operation,
          "io",
          undefined,
          errorMessage(cause),
          { ...details, cause },
        );
  },
});

const tvFailure = (
  operation: TvOperation,
  format: string,
  description: string,
  cause: unknown,
  input: InspectTizenPackageInput | InspectWebosPackageInput,
  snapshot?: StableArtifactSnapshot,
  partial?: TizenPackage | WebosPackage,
) => {
  const failure = classifyProviderFailure(
    cause,
    tvFailureDialect(operation, format, description, input),
  );
  if (partial !== undefined && failure.partialObservation === undefined)
    failure.retainPartialObservation(partial);
  const observation = completedStableArtifactObservation(
    cause,
    input.path,
    snapshot,
  );
  if (failure.partialObservation === undefined && observation !== undefined) {
    failure.retainPartialObservation(observation);
  }
  return failure;
};

/** Portable offline reader for Samsung Tizen .wgt and LG webOS .ipk packages. */
export class TvPackageProvider {
  readonly identity = TV_PACKAGE_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      TV_PACKAGE_PROVIDER_IDENTITY,
      "inspect_tizen_package",
    );
  }

  inspectTizen(
    input: InspectTizenPackageInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    let partial: TizenPackage | undefined;
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      async (bytes, artifact) => {
        if (options?.signal?.aborted)
          throw cancelledBy("inspect_tizen_package", options.signal);
        const parsed = await parseTizenPackage(
          bytes,
          input,
          options?.signal,
          (stage) => {
            partial = tizenPackageSchema.parse({ artifact, ...stage });
          },
        ).catch((cause: unknown) => {
          if (
            options?.signal?.aborted &&
            Object.is(cause, options.signal.reason)
          )
            throw cancelledBy("inspect_tizen_package", options.signal);
          throw cause;
        });
        partial = tizenPackageSchema.parse({ artifact, ...parsed });
        if (options?.signal?.aborted)
          throw cancelledBy("inspect_tizen_package", options.signal);
        return { artifact, ...parsed };
      },
      (cause, input, snapshot) =>
        tvFailure(
          "inspect_tizen_package",
          TIZEN_PACKAGE_FORMAT,
          "Samsung Tizen .wgt package",
          cause,
          input,
          snapshot,
          partial,
        ),
    );
  }

  inspectWebos(
    input: InspectWebosPackageInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    let partial: WebosPackage | undefined;
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      async (bytes, artifact) => {
        if (options?.signal?.aborted)
          throw cancelledBy("inspect_webos_package", options.signal);
        const parsed = await parseWebosPackage(
          bytes,
          input,
          options?.signal,
          (stage) => {
            partial = webosPackageSchema.parse({ artifact, ...stage });
          },
        );
        partial = webosPackageSchema.parse({ artifact, ...parsed });
        if (options?.signal?.aborted)
          throw cancelledBy("inspect_webos_package", options.signal);
        return { artifact, ...parsed };
      },
      (cause, input, snapshot) =>
        tvFailure(
          "inspect_webos_package",
          WEBOS_PACKAGE_FORMAT,
          "LG webOS .ipk package",
          cause,
          input,
          snapshot,
          partial,
        ),
    );
  }
}
