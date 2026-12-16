import {
  machoEncryptionUnknownLimitation,
  machoTargetEncryptionLimitations,
  machoTargetSliceOffset,
  type MachoProgramInput,
} from "../domain/apple/machoEncryptionLimitations.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import type { ArtifactResourceScope } from "./ArtifactResourceScope.js";
import { withMachoTargetSource } from "./MachoTargetSource.js";
import { errorMessage } from "../kernel/errorMessage.js";

export const readMachoTargetEncryptionLimitations = async (
  target: BinaryTarget,
  program: MachoProgramInput,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> => {
  const sliceOffset = machoTargetSliceOffset(target);
  if (sliceOffset === undefined) return [];
  try {
    return await withMachoTargetSource(target, resources, signal, (source) =>
      machoTargetEncryptionLimitations(
        (at, length) => {
          const start = Math.min(at, source.bytes);
          return source.readSlice(
            0,
            source.bytes,
            start,
            Math.min(length, source.bytes - start),
          );
        },
        source.bytes,
        sliceOffset,
        program,
      ),
    );
  } catch (cause: unknown) {
    if (
      cause instanceof ArtifactReaderFailure &&
      (cause.cleanup !== undefined || cause.reason === "cancelled")
    )
      throw cause;
    return [
      machoEncryptionUnknownLimitation(
        `the selected input could not be read against its admitted digest (${errorMessage(cause)})`,
      ),
    ];
  }
};
