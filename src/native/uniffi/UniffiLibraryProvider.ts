import {
  artifactFilePrimaryFacts,
  closeArtifactResources,
  projectStableArtifactFailure,
  selectedFileRequirement,
  type StableArtifactSnapshot,
  readStableArtifact,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { UniffiLibraryPort } from "../../ports/binaryDiagnostics/UniffiLibraryPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { UNIFFI_LIBRARY_PROVIDER } from "../../domain/investigationProviders.js";
import { isNativeStructureFailure } from "../../domain/binaryContainer.js";
import { nativeStructureConstraint } from "../../domain/native/nativeStructureBudget.js";
import {
  UNIFFI_LIBRARY_FORMAT,
  uniffiLibraryBudgetLimit,
  type InspectUniffiLibraryInput,
  type UniffiLibraryBudget,
} from "../../domain/native/uniffiLibrary.js";
import { readUniffiLibrary } from "../../domain/native/uniffiLibraryDecoder.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { err, ok } from "../../domain/result.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";

const OPERATION = "inspect_uniffi_library";

/** The export reader's and decoder's limit names, by the budget that sets each. */
const BUDGET_OF_LIMIT: Readonly<Record<string, UniffiLibraryBudget>> = {
  rows: "max_entries",
  retained_text: "max_text_bytes",
  max_text_bytes: "max_text_bytes",
};

const recovery = (
  input: InspectUniffiLibraryInput,
  parameter: UniffiLibraryBudget,
  required?: number | bigint,
) => ({
  retryable: false as const,
  limit: {
    ...uniffiLibraryBudgetLimit(parameter, input[parameter]),
    ...(typeof required === "number" ? { required_value: required } : {}),
  },
});

const failureFor = (
  cause: unknown,
  input: InspectUniffiLibraryInput,
  snapshot?: StableArtifactSnapshot,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  return projectStableArtifactFailure(
    cause,
    classifyProviderFailure(
      facts.cause,
      offlineArtifactFailureDialect(facts, {
        operation: OPERATION,
        providerId: UNIFFI_LIBRARY_PROVIDER.id,
        path: input.path,
        description: "UniFFI library",
        recognise: (failure) => {
          if (isNativeStructureFailure(failure))
            return nativeStructureConstraint(OPERATION, failure, input.path);
          // The export reader and the decoder both name limits this call sets.
          if (
            !(failure instanceof ParseFailureError) ||
            failure.failure.kind !== "limit"
          )
            return undefined;
          const { name, required } = failure.failure.limit;
          const parameter = BUDGET_OF_LIMIT[name];
          if (parameter === undefined) return undefined;
          return parseLimitConstraint(
            OPERATION,
            "capacity",
            failure as ParseFailureError<"limit">,
            recovery(input, parameter, required),
          );
        },
        fileSize: (failure) =>
          parseLimitConstraint(
            OPERATION,
            "file-size",
            decodeLimit(
              UNIFFI_LIBRARY_FORMAT,
              failure.message,
              { name: "max_file_bytes", maximum: input.max_file_bytes },
              { cause: failure },
            ),
            {
              retryable: false,
              limit: {
                ...uniffiLibraryBudgetLimit(
                  "max_file_bytes",
                  input.max_file_bytes,
                ),
                ...selectedFileRequirement(failure),
              },
            },
          ),
      }),
    ),
    input.path,
    UNIFFI_LIBRARY_PROVIDER.id,
    OPERATION,
    snapshot,
  );
};

/** Portable UniFFI reader over one bounded, identity-checked regular file. */
export class UniffiLibraryProvider implements UniffiLibraryPort {
  readonly identity = UNIFFI_LIBRARY_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      UNIFFI_LIBRARY_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: InspectUniffiLibraryInput, options?: ExecutionOptions) {
    let snapshot: StableArtifactSnapshot | undefined;
    try {
      snapshot = await this.#resources.run(() =>
        readStableArtifact(
          input.path,
          input.max_file_bytes,
          options?.signal,
          undefined,
          this.#resources,
        ),
      );
      return ok(
        readUniffiLibrary(
          snapshot.bytes,
          {
            path: input.path,
            sha256: snapshot.sha256,
            bytes: snapshot.bytes.length,
          },
          input,
        ),
      );
    } catch (cause) {
      return err(failureFor(cause, input, snapshot));
    }
  }
}
