import { maxFileBytesReadBudget } from "../../domain/artifactReadBudget.js";
import { KERNEL_SYMBOLS_PROVIDER } from "../../domain/investigationProviders.js";
import {
  KERNEL_SYMBOLS_FILE_CEILING_BYTES,
  MAX_INSPECT_KERNEL_SYMBOLS_READ_BYTES,
  kernelSymbolTextLimit,
  type InspectKernelSymbolsInput,
  type KernelSymbols,
} from "../../domain/native/kernelSymbols.js";
import { err, ok } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { KernelSymbolsPort } from "../../ports/binaryDiagnostics/KernelSymbolsPort.js";
import {
  ArtifactResourceScope,
  assertArtifactReadActive,
  closeArtifactScope,
  withStableArtifactHandle,
} from "../../resources/index.js";
import { projectPeBinaryFailure } from "../pe/PeBinaryFailure.js";
import {
  KERNEL_NAMES_REGION_LIMIT,
  KERNEL_TEXT_LIMIT,
  parseKernelSymbolsFromHandle,
} from "./KernelSymbolsParser.js";

const OPERATION = "inspect_kernel_symbols";

const CEILING = {
  name: "The kernel-image whole-file ceiling (1 GiB)",
  bytes: KERNEL_SYMBOLS_FILE_CEILING_BYTES,
} as const;

export class KernelSymbolsProvider implements KernelSymbolsPort {
  readonly identity = KERNEL_SYMBOLS_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      KERNEL_SYMBOLS_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: InspectKernelSymbolsInput, options?: ExecutionOptions) {
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    let completed: KernelSymbols | undefined;
    try {
      return ok(
        await this.#resources.run(
          () =>
            withStableArtifactHandle<KernelSymbols>(
              input.path,
              KERNEL_SYMBOLS_FILE_CEILING_BYTES,
              {
                readBudget: maxFileBytesReadBudget(
                  input.max_file_bytes,
                  MAX_INSPECT_KERNEL_SYMBOLS_READ_BYTES,
                ),
                retainBytes: () => 0,
                signal: options?.signal,
                resourceScope: this.#resources,
                onIdentity: (identity) => {
                  observed = identity;
                },
                onVerifiedResult: (report) => {
                  completed = report;
                },
              },
              async (handle) => {
                assertArtifactReadActive(options?.signal);
                const report = await parseKernelSymbolsFromHandle(
                  handle,
                  {
                    path: input.path,
                    sha256: handle.sha256,
                    bytes: handle.size,
                  },
                  input,
                  options?.signal,
                );
                assertArtifactReadActive(options?.signal);
                return report;
              },
            ),
          options?.signal,
        ),
      );
    } catch (cause) {
      return err(
        projectPeBinaryFailure<
          typeof KERNEL_TEXT_LIMIT | typeof KERNEL_NAMES_REGION_LIMIT
        >(
          cause,
          { path: input.path, max_file_bytes: input.max_file_bytes },
          {
            operation: OPERATION,
            providerId: KERNEL_SYMBOLS_PROVIDER.id,
            field: "path",
            description: "kernel image",
            fileCeiling: CEILING,
            limits: [KERNEL_TEXT_LIMIT, KERNEL_NAMES_REGION_LIMIT],
            limitRecovery: (limit, failure) =>
              limit === KERNEL_NAMES_REGION_LIMIT
                ? {
                    retryable: false,
                    remediationAction:
                      "The names-region ceiling is fixed. Select an image whose kallsyms markers describe a smaller names region.",
                  }
                : {
                    retryable: false,
                    limit: kernelSymbolTextLimit(
                      failure.maximum_bytes,
                      failure.failure.limit.required,
                    ),
                  },
            ...(completed === undefined ? {} : { completed }),
          },
          observed,
        ),
      );
    }
  }
}
