import {
  maxFileBytesReadBudget,
  PE_FILE_CEILING_BYTES,
} from "../../domain/artifactReadBudget.js";
import {
  artifactFileCeilingConstraint,
  artifactReadBudgetConstraint,
  closeArtifactScope,
  ArtifactReaderFailure,
  readAdmittedRange,
  withStableArtifactHandle,
  ArtifactResourceScope,
  artifactParseFailure,
  type StableArtifactFileSystem,
  type StableArtifactHandle,
} from "../../resources/index.js";
import type { PeResourcesPort } from "../../ports/binaryDiagnostics/PeResourcesPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import {
  peResourceEntryLimit,
  peResourceMetadataLimit,
  MAX_INSPECT_PE_FILE_BYTES,
  type InspectPeResourcesInput,
} from "../../domain/native/peResources.js";
import { err, ok } from "../../domain/result.js";
import { PE_RESOURCES_PROVIDER } from "../../domain/investigationProviders.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import {
  parsePeResourcesFromSource,
  peResourceLimitBoundary,
} from "../../domain/pe/peResourceInventory.js";

const PE_HEADER_PREFIX_BYTES = 4096;

export class PeResourcesProvider implements PeResourcesPort {
  readonly identity = PE_RESOURCES_PROVIDER;
  readonly #resources = new ArtifactResourceScope();
  readonly #fileSystem: StableArtifactFileSystem | undefined;

  constructor(options?: { readonly fileSystem?: StableArtifactFileSystem }) {
    this.#fileSystem = options?.fileSystem;
  }

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      PE_RESOURCES_PROVIDER,
      "inspect_pe_resources",
    );
  }

  async inspect(input: InspectPeResourcesInput, options?: ExecutionOptions) {
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return await this.#resources.run(async () =>
        withStableArtifactHandle(
          input.path,
          PE_FILE_CEILING_BYTES,
          {
            readBudget: maxFileBytesReadBudget(
              input.max_file_bytes,
              MAX_INSPECT_PE_FILE_BYTES,
            ),
            retainBytes: (size) => Math.min(size, PE_HEADER_PREFIX_BYTES),
            signal: options?.signal,
            resourceScope: this.#resources,
            ...(this.#fileSystem === undefined
              ? {}
              : { fileSystem: this.#fileSystem }),
            onIdentity: (identity) => {
              observed = identity;
            },
          },
          async (handle) => {
            const coveredHandle: StableArtifactHandle = {
              ...handle,
              readRange: (offset, length) =>
                Number.isSafeInteger(offset) &&
                Number.isSafeInteger(length) &&
                offset >= 0 &&
                length >= 0 &&
                offset + length <= handle.prefix.length
                  ? Promise.resolve(
                      handle.prefix.subarray(offset, offset + length),
                    )
                  : readAdmittedRange("PE resources", handle, offset, length),
            };
            try {
              return ok(
                await parsePeResourcesFromSource(
                  coveredHandle,
                  {
                    path: input.path,
                    sha256: handle.sha256,
                    bytes: handle.size,
                  },
                  input,
                  options?.signal,
                ),
              );
            } catch (cause) {
              if (
                isParseLimit(cause, "pe") &&
                !Object.is(cause, options?.signal?.reason)
              )
                throw cause;
              throw artifactParseFailure(cause, options?.signal);
            }
          },
        ),
      );
    } catch (cause) {
      return err(peResourcesFailure(cause, input, observed));
    }
  }
}

const peResourcesFailure = (
  cause: unknown,
  input: InspectPeResourcesInput,
  observed?: { readonly sha256: string; readonly bytes: number },
) => {
  const operation = "inspect_pe_resources";
  const reportedLimitContext = {
    max_file_bytes: input.max_file_bytes,
    max_entries: input.max_entries,
  };
  return projectOfflineArtifactFailure(
    cause,
    {
      providerId: PE_RESOURCES_PROVIDER.id,
      operation,
      path: input.path,
      description: "PE image",
      fallbackMessage: "PE artifact inspection failed.",
      recognise: (failure, origin) => {
        const readBudget = artifactReadBudgetConstraint(
          operation,
          failure,
          reportedLimitContext,
        );
        if (readBudget !== undefined) return readBudget;
        if (
          origin === "owned-or-classified" &&
          failure instanceof ArtifactReaderFailure &&
          failure.reason === "limit" &&
          failure.boundary === "file-size"
        )
          return artifactFileCeilingConstraint(
            operation,
            failure,
            {
              name: "The PE whole-file ceiling (32-bit file offsets)",
              bytes: PE_FILE_CEILING_BYTES,
            },
            reportedLimitContext,
          );
        if (origin === "owned-or-classified" && isParseLimit(failure, "pe")) {
          const { limit } = failure.failure;
          const boundary = peResourceLimitBoundary(limit);
          if (boundary === "memory")
            return parseLimitConstraint(operation, boundary, failure, {
              reportedLimitContext: {
                ...reportedLimitContext,
                maximum_metadata_bytes: limit.maximum,
              },
              retryable: false,
              limit: peResourceMetadataLimit(limit.maximum),
            });
          if (boundary === "capacity")
            return parseLimitConstraint(operation, boundary, failure, {
              reportedLimitContext: {
                ...reportedLimitContext,
                max_entries: limit.maximum,
              },
              retryable: false,
              limit: peResourceEntryLimit(limit.maximum),
            });
        }
        if (
          origin === "owned-or-classified" &&
          failure instanceof ArtifactReaderFailure &&
          failure.reason === "limit"
        )
          return new AnalysisResourceConstraintError(
            operation,
            failure.boundary ?? "memory",
            failure.message,
            reportedLimitContext,
            { cause: failure, measuredExhaustion: true },
          );
        return undefined;
      },
    },
    observed,
  );
};
