import { maxFileBytesReadBudget } from "../../domain/artifactReadBudget.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import {
  artifactFileCeilingConstraint,
  artifactReadBudgetConstraint,
  assertArtifactReadActive,
  closeArtifactScope,
  withStableArtifactHandle,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { MachoUnwindRangesPort } from "../../ports/binaryDiagnostics/MachoUnwindRangesPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import {
  BinaryResourceFailure,
  binaryResourceAllowance,
} from "../../domain/binaryContainer.js";
import { nativeStructureConstraint } from "../../domain/native/nativeStructureBudget.js";
import {
  MACHO_UNWIND_FILE_CEILING_BYTES,
  MAX_INSPECT_MACHO_UNWIND_FILE_BYTES,
  machoUnwindEntryLimit,
  type InspectMachoUnwindRangesInput,
  type MachoUnwindRanges,
} from "../../domain/native/machoUnwindRanges.js";
import { err, ok } from "../../domain/result.js";
import { MACHO_UNWIND_RANGES_PROVIDER } from "../../domain/investigationProviders.js";
import { parseMachoUnwindRangesFromHandle } from "./MachoUnwindRanges.js";
import { MACHO_UNWIND_ENTRY_LIMIT } from "./MachoUnwindTable.js";

const OPERATION = "inspect_macho_unwind_ranges";
const HEADER_PREFIX_BYTES = 4096;
const FILE_CEILING = {
  name: "The Mach-O whole-file ceiling (32-bit section and FAT32 offsets)",
  bytes: MACHO_UNWIND_FILE_CEILING_BYTES,
} as const;

export class MachoUnwindRangesProvider implements MachoUnwindRangesPort {
  readonly identity = MACHO_UNWIND_RANGES_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      MACHO_UNWIND_RANGES_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectMachoUnwindRangesInput,
    options?: ExecutionOptions,
  ) {
    const signal = options?.signal;
    let completed: MachoUnwindRanges | undefined;
    let snapshot:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return await this.#resources.run(async () => {
        const report = await withStableArtifactHandle<MachoUnwindRanges>(
          input.path,
          FILE_CEILING.bytes,
          {
            readBudget: maxFileBytesReadBudget(
              input.max_file_bytes,
              MAX_INSPECT_MACHO_UNWIND_FILE_BYTES,
            ),
            retainBytes: (size) => Math.min(size, HEADER_PREFIX_BYTES),
            signal,
            resourceScope: this.#resources,
            onIdentity: (identity) => {
              snapshot = identity;
            },
            onVerifiedResult: (value) => {
              completed = value;
            },
          },
          async (handle) => {
            assertArtifactReadActive(signal);
            const value = await parseMachoUnwindRangesFromHandle(
              handle,
              { path: input.path, sha256: handle.sha256, bytes: handle.size },
              input,
              signal,
            );
            assertArtifactReadActive(signal);
            return value;
          },
        );
        return ok(report);
      }, options?.signal);
    } catch (cause) {
      return err(machoUnwindRangesFailure(cause, input, snapshot, completed));
    }
  }
}

const machoUnwindRangesFailure = (
  cause: unknown,
  input: InspectMachoUnwindRangesInput,
  snapshot?: { readonly sha256: string; readonly bytes: number },
  completed?: MachoUnwindRanges,
) => {
  return projectOfflineArtifactFailure(
    cause,
    {
      providerId: MACHO_UNWIND_RANGES_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "Mach-O image",
      fallbackMessage: "Mach-O unwind-range inspection failed.",
      recognise: (failure) => {
        const readBudget = artifactReadBudgetConstraint(OPERATION, failure, {
          max_file_bytes: input.max_file_bytes,
        });
        if (readBudget !== undefined) return readBudget;
        const structure = nativeStructureConstraint(
          OPERATION,
          failure,
          input.path,
        );
        if (structure !== undefined) return structure;
        if (
          !(failure instanceof BinaryResourceFailure) ||
          binaryResourceAllowance(failure, [MACHO_UNWIND_ENTRY_LIMIT]) === null
        )
          return undefined;
        const { required } = failure.failure.limit;
        return parseLimitConstraint(OPERATION, "capacity", failure, {
          path: input.path,
          retryable: false,
          limit: {
            ...machoUnwindEntryLimit(failure.maximum_bytes),
            ...(typeof required === "number"
              ? { required_value: required }
              : {}),
          },
        });
      },
      fileSize: (failure) =>
        artifactFileCeilingConstraint(OPERATION, failure, FILE_CEILING, {
          max_file_bytes: input.max_file_bytes,
        }),
    },
    snapshot,
    completed,
  );
};
