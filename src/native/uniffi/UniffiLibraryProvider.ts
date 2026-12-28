import { inspectScopedBufferedArtifact } from "../../providers/inspectBufferedArtifact.js";
import {
  closeArtifactScope,
  assertArtifactReadActive,
  yieldArtifactRead,
  type StableArtifactSnapshot,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { UniffiLibraryPort } from "../../ports/binaryDiagnostics/UniffiLibraryPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { UNIFFI_LIBRARY_PROVIDER } from "../../domain/investigationProviders.js";
import { nativeStructureConstraint } from "../../domain/native/nativeStructureBudget.js";
import {
  UNIFFI_LIBRARY_FORMAT,
  uniffiLibraryBudgetLimit,
  type InspectUniffiLibraryInput,
  type UniffiLibraryBudget,
} from "../../domain/native/uniffiLibrary.js";
import { readUniffiLibrarySteps } from "../../domain/native/uniffiLibraryDecoder.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import { artifactFileSizeConstraintFor } from "../../providers/offlineArtifactFailure.js";

const OPERATION = "inspect_uniffi_library";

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
  return projectOfflineArtifactFailure(
    cause,
    {
      operation: OPERATION,
      providerId: UNIFFI_LIBRARY_PROVIDER.id,
      path: input.path,
      description: "UniFFI library",
      recognise: (failure) => {
        const structure = nativeStructureConstraint(
          OPERATION,
          failure,
          input.path,
        );
        if (structure !== undefined) return structure;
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
      fileSize: artifactFileSizeConstraintFor(
        OPERATION,
        UNIFFI_LIBRARY_FORMAT,
        () => uniffiLibraryBudgetLimit("max_file_bytes", input.max_file_bytes),
      ),
    },
    snapshot,
  );
};

export class UniffiLibraryProvider implements UniffiLibraryPort {
  readonly identity = UNIFFI_LIBRARY_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      UNIFFI_LIBRARY_PROVIDER,
      OPERATION,
    );
  }

  inspect(input: InspectUniffiLibraryInput, options?: ExecutionOptions) {
    const signal = options?.signal;
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      async (bytes, identity, selected) => {
        assertArtifactReadActive(signal);
        const steps = readUniffiLibrarySteps(bytes, identity, selected);
        try {
          for (;;) {
            const next = steps.next();
            if (signal !== undefined) await yieldArtifactRead(signal);
            if (next.done) return next.value;
          }
        } finally {
          steps.return(undefined as never);
        }
      },
      failureFor,
    );
  }
}
