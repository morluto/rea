import { inspectElfArtifact } from "./elfArtifactInspection.js";
import {
  closeArtifactScope,
  ArtifactReaderFailure,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { KernelModulePort } from "../../ports/binaryDiagnostics/KernelModulePort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  AnalysisResourceConstraintError,
  parameterFileSizeConstraint,
} from "../../domain/analysisErrorCore.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import {
  KERNEL_MODULE_READ_BUDGETS,
  type InspectKernelModuleInput,
  type KernelModule,
} from "../../domain/native/kernelModule.js";
import { elfReadBudgetLimit } from "../../domain/native/elfReadBudgets.js";
import { KERNEL_MODULE_PROVIDER } from "../../domain/investigationProviders.js";
import { nativeStructureConstraint } from "../../domain/native/nativeStructureBudget.js";
import { parseKernelModuleFromHandle } from "./KernelModuleParser.js";

const OPERATION = "inspect_kernel_module";

export class KernelModuleProvider implements KernelModulePort {
  readonly identity = KERNEL_MODULE_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      KERNEL_MODULE_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: InspectKernelModuleInput, options?: ExecutionOptions) {
    return inspectElfArtifact(
      this.#resources,
      input,
      options,
      (handle, artifact) =>
        parseKernelModuleFromHandle(handle, artifact, input, options?.signal),
      (cause, observed) =>
        kernelModuleFailure(
          cause,
          input,
          observed.identity,
          observed.completed,
        ),
    );
  }
}

const kernelModuleFailure = (
  cause: unknown,
  input: InspectKernelModuleInput,
  observed: { readonly sha256: string; readonly bytes: number } | undefined,
  completed: KernelModule | undefined,
) => {
  return projectOfflineArtifactFailure(
    cause,
    {
      providerId: KERNEL_MODULE_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "kernel module",
      fallbackMessage: "Kernel module inspection failed.",
      recognise: (failure, origin) => {
        const structure = nativeStructureConstraint(OPERATION, failure);
        if (structure !== undefined) return structure;
        if (
          origin === "owned-or-classified" &&
          failure instanceof ArtifactReaderFailure &&
          failure.reason === "limit"
        ) {
          const context = { max_entries: input.max_entries };
          if (failure.boundary === "file-size")
            return parameterFileSizeConstraint(
              OPERATION,
              failure.message,
              elfReadBudgetLimit(
                KERNEL_MODULE_READ_BUDGETS,
                "max_file_bytes",
                input.max_file_bytes,
              ),
              failure.observedBytes,
              { cause: failure, reportedLimitContext: context },
            );
          return new AnalysisResourceConstraintError(
            OPERATION,
            failure.boundary ?? "memory",
            failure.message,
            { max_file_bytes: input.max_file_bytes, ...context },
            failure.boundary === "capacity"
              ? {
                  cause: failure,
                  retryable: false,
                  limit: elfReadBudgetLimit(
                    KERNEL_MODULE_READ_BUDGETS,
                    "max_entries",
                    input.max_entries,
                  ),
                }
              : failure.boundary === "memory" &&
                  failure.fixedAllowance !== undefined
                ? {
                    cause: failure,
                    retryable: false,
                    fixedAllowance: failure.fixedAllowance,
                  }
                : { cause: failure },
          );
        }
        return undefined;
      },
    },
    observed,
    completed,
  );
};
