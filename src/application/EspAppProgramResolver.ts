import { BinaryTargetError } from "../domain/configurationErrors.js";
import {
  selectEspAppMapping,
  type EspAppSelection,
} from "../domain/firmware/espAppMapping.js";
import {
  readEspAppProgram,
  type EspAppProgram,
} from "../domain/firmware/espAppProgram.js";
import type { EspFlashSelection } from "../domain/firmware/espFlashLocation.js";
import type { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { err, type Result } from "../domain/result.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFileCancellationError,
  bindArtifactFileCleanup,
} from "../resources/index.js";
import { scanCanonicalWithMemberAccessInScope } from "../artifacts/inventory/scanCanonical.js";

type Resolution = Result<
  EspAppProgram,
  BinaryTargetError | AnalysisCancelledError
>;

export const resolveEspAppProgram = async (
  path: string,
  options: {
    readonly selectedPath: string;
    readonly sha256: string;
    readonly selection: EspAppSelection;
    readonly flash: EspFlashSelection;
    readonly resources: ArtifactResourceScope | undefined;
    readonly signal: AbortSignal | undefined;
  },
): Promise<Resolution> => {
  const resourceScope = options.resources ?? new ArtifactResourceScope();
  try {
    return await scanCanonicalWithMemberAccessInScope<Resolution>(
      path,
      {
        expectedRootSha256: options.sha256,
        espFlashSelection: options.flash,
        signal: options.signal,
        retainRootSource: true,
        resourceScope,
      },
      async (inventory, members) => {
        const mapping = selectEspAppMapping(inventory, options.selection);
        if (!mapping.ok) {
          const { kind, message } = mapping.error;
          const diagnostics = {
            reason: kind,
            occurrence_id: options.selection.occurrenceId,
            sha256: options.sha256,
          };
          if (mapping.error.kind === "chip-mismatch") {
            const { declaredChip } = mapping.error;
            return err(
              new BinaryTargetError(path, message, {
                constraint: "load_selection_rejected",
                field: "chip",
                remediationAction: `Check the selected app partition. If intended, reopen with chip=${declaredChip}, the same occurrence_id and the same flash offsets. Otherwise choose another occurrence with inspect_artifact.`,
                related: {
                  parameters: ["chip", "occurrence_id"],
                  operations: ["inspect_artifact"],
                },
                diagnostics: {
                  ...diagnostics,
                  requested_chip: options.selection.chip,
                  declared_chip: declaredChip,
                },
              }),
            );
          }
          const staleSelection = kind === "invalid-occurrence";
          return err(
            new BinaryTargetError(path, message, {
              ...(staleSelection
                ? {
                    constraint: "load_selection_rejected",
                    field: "occurrence_id",
                    remediationAction:
                      "Use open_binary on this dump with format esp-flash-image and the same flash offsets, then run inspect_artifact. Use the chosen app partition's occurrence_id.",
                    related: {
                      parameters: [
                        "occurrence_id",
                        "flash_offset",
                        "partition_table_offset",
                      ],
                      operations: ["open_binary", "inspect_artifact"],
                    },
                  }
                : {
                    constraint: "file_format_rejected",
                    remediationAction: message,
                  }),
              diagnostics,
            }),
          );
        }
        if (members.readRootRange === undefined)
          return err(
            new BinaryTargetError(
              path,
              "The original ESP flash dump is unavailable for checking segment bytes. Reopen the dump.",
              { constraint: "file_format_rejected" },
            ),
          );
        const program = await readEspAppProgram(
          mapping.value,
          members.readRootRange,
        );
        return program.ok
          ? program
          : err(
              new BinaryTargetError(path, program.error, {
                constraint: "file_format_rejected",
                remediationAction: program.error,
              }),
            );
      },
      undefined,
      options.selectedPath,
    );
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactReaderFailure)) throw cause;
    const details = {
      cleanup: cause.cleanup,
      partialObservation: cause.partialObservation,
    };
    const error =
      cause.reason === "cancelled"
        ? artifactFileCancellationError("resolve_binary_target", cause, details)
        : new BinaryTargetError(path, cause.userMessage ?? cause.message, {
            cause,
            ...details,
            constraint: "file_format_rejected",
            remediationAction:
              "Select a whole ESP flash dump that contains its partition table. For a dump that starts elsewhere in flash, supply flash_offset or partition_table_offset. To inspect a standalone app image, omit format.",
          });
    bindArtifactFileCleanup(cause, error);
    return err(error);
  }
};
