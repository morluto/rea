import { machoSliceEncryptionLimitations } from "../domain/apple/machoEncryptionLimitations.js";
import { readMachoEncryption } from "../domain/apple/machoEncryptionReader.js";
import type { ReadAt } from "../domain/apple/machoLoadCommandReader.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";

// Segment and section records for mapping the ciphertext range to VM
// addresses. A slice past it keeps its status with file offsets only.
const MAPPING_RECORDS = 4096;

/** Input file offset of the Mach-O slice Ghidra imports, if the target is one. */
export const ghidraMachoSliceOffset = (
  target: BinaryTarget,
): number | undefined =>
  target.format === "mach-o"
    ? 0
    : target.format === "mach-o-universal"
      ? target.universalSlice.offset
      : undefined;

const unknownEncryption = (reason: string): string =>
  `Encryption status of the imported Mach-O slice is unknown: ${reason}. Results may be derived from ciphertext.`;

const PROJECT_APPLICABILITY =
  "The selected Ghidra project may rebase, patch or decrypt this image; whether its program memory still holds this ciphertext, and at which addresses, is unknown.";

/**
 * Limitations that the source slice's LC_ENCRYPTION_INFO(_64) state places on
 * results derived from its bytes. A program REA imported from the source has
 * the file's declared VM layout; a selected project's program may not, so its
 * limitation names file offsets only and leaves applicability unknown.
 */
export const ghidraMachoEncryptionLimitations = async (
  read: ReadAt,
  size: number,
  sliceOffset: number,
  program: "imported" | "existing-project",
): Promise<string[]> => {
  const facts = await readMachoEncryption(read, size, MAPPING_RECORDS);
  if (facts.status === "not-mach-o")
    return [unknownEncryption("the imported bytes are not Mach-O")];
  if (facts.status === "failed")
    return [
      unknownEncryption(
        `the load commands could not be read (${facts.failure.kind})`,
      ),
    ];
  const slice = facts.slices.find(
    (candidate) => candidate.container_file_offset === sliceOffset,
  );
  if (slice === undefined)
    return [
      unknownEncryption(`no slice starts at offset ${String(sliceOffset)}`),
    ];
  if (program === "imported") return machoSliceEncryptionLimitations(slice);
  const limitations = machoSliceEncryptionLimitations(slice, {
    vmAddresses: false,
  });
  return slice.status === "encrypted"
    ? [...limitations, PROJECT_APPLICABILITY]
    : limitations;
};
