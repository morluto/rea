import { inspectElfArtifact } from "./elfArtifactInspection.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import {
  closeArtifactScope,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { ElfUnwindRangesPort } from "../../ports/binaryDiagnostics/ElfUnwindRangesPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import {
  elfUnwindBudgetLimit,
  type ElfUnwindRanges,
  type InspectElfUnwindRangesInput,
} from "../../domain/native/elfUnwindRanges.js";
import { ELF_UNWIND_RANGES_PROVIDER } from "../../domain/investigationProviders.js";
import { nativeStructureConstraint } from "../../domain/native/nativeStructureBudget.js";
import {
  ELF_UNWIND_FORMAT,
  ELF_UNWIND_RECORD_LIMIT,
  parseElfUnwindRangesFromHandle,
} from "./ElfUnwindTables.js";

const OPERATION = "inspect_elf_unwind_ranges";

export class ElfUnwindRangesProvider implements ElfUnwindRangesPort {
  readonly identity = ELF_UNWIND_RANGES_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      ELF_UNWIND_RANGES_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectElfUnwindRangesInput,
    options?: ExecutionOptions,
  ) {
    const signal = options?.signal;
    return inspectElfArtifact(
      this.#resources,
      input,
      { signal },
      (handle, artifact) =>
        parseElfUnwindRangesFromHandle(handle, artifact, input, signal),
      (cause, observed) =>
        elfUnwindFailure(cause, input, observed.identity, observed.completed),
    );
  }
}

const elfUnwindFailure = (
  cause: unknown,
  input: InspectElfUnwindRangesInput,
  snapshot?: { readonly sha256: string; readonly bytes: number },
  completed?: ElfUnwindRanges,
) => {
  return projectOfflineArtifactFailure(
    cause,
    {
      providerId: ELF_UNWIND_RANGES_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "ELF image",
      fallbackMessage: "ELF unwind inspection failed.",
      recognise: (failure) => {
        if (isParseLimit(failure, ELF_UNWIND_FORMAT)) {
          const { limit } = failure.failure;
          const records = limit.name === ELF_UNWIND_RECORD_LIMIT;
          return parseLimitConstraint(OPERATION, "capacity", failure, {
            legacyMaximumKey: records ? "max_ranges" : "maximum_bytes",
            reportedLimitContext: records
              ? { max_file_bytes: input.max_file_bytes }
              : { limit: input.limit },
            retryable: false,
            limit: elfUnwindBudgetLimit(
              records ? "max_ranges" : "max_text_bytes",
              limit.maximum,
            ),
          });
        }
        return nativeStructureConstraint(OPERATION, failure);
      },
      fileSize: (failure) =>
        new AnalysisResourceConstraintError(
          OPERATION,
          "file-size",
          failure.message,
          {
            max_file_bytes: input.max_file_bytes,
            max_ranges: input.max_ranges,
          },
          {
            cause: failure,
            retryable: false,
            limit: elfUnwindBudgetLimit("max_file_bytes", input.max_file_bytes),
          },
        ),
    },
    snapshot,
    completed,
  );
};
