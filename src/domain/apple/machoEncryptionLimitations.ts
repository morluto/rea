import type { BinaryTarget } from "../binaryTargetTypes.js";
import type { MachoSliceEncryption } from "./machoEncryption.js";
import { readMachoEncryption } from "./machoEncryptionReader.js";
import type { ReadAt } from "./machoLoadCommandReader.js";

const sliceName = (slice: MachoSliceEncryption): string =>
  slice.architecture === null
    ? `slice at offset ${slice.container_file_offset}`
    : `${slice.architecture} slice`;

/** VM ranges of the ciphertext, when the range maps to file-backed segments. */
const vmRanges = (slice: MachoSliceEncryption): string | null => {
  const mapping = slice.range?.mapping;
  if (mapping?.status !== "mapped") return null;
  const ranges = mapping.fragments.flatMap((fragment) =>
    fragment.vm_start === null || fragment.vm_end === null
      ? []
      : [`${fragment.vm_start}-${fragment.vm_end}`],
  );
  return ranges.length === 0 ? null : ranges.join(", ");
};

/**
 * What one slice's encryption state means for analysis derived from its
 * bytes. A ciphertext range names input file offsets and, when mapped and
 * selected, the file's declared VM addresses, so address-based results from
 * a program loaded at those addresses can be checked against it.
 */
export const machoSliceEncryptionLimitations = (
  slice: MachoSliceEncryption,
  options: { readonly vmAddresses: boolean } = { vmAddresses: true },
): string[] => {
  const name = sliceName(slice);
  if (slice.status === "malformed" || slice.status === "unknown")
    return [
      `Encryption status of the ${name} is ${slice.status}: ${slice.reason ?? "no reason recorded"}.`,
    ];
  const { range } = slice;
  if (slice.status !== "encrypted" || range === null) return [];
  const cryptid = slice.commands[0]?.cryptid ?? null;
  if (range.container_start === range.container_end)
    return [
      `The ${name} declares encryption (cryptid ${cryptid}) over an empty range; no bytes are marked as ciphertext.`,
    ];
  const vm = options.vmAddresses ? vmRanges(slice) : null;
  return [
    `Bytes ${range.container_start}-${range.container_end} (input file offsets, end exclusive) of the ${name} are ciphertext (cryptid ${cryptid})${vm === null ? "" : `, at VM addresses ${vm} (end exclusive)`}; disassembly, decompilation, strings and references derived from them do not describe program code.`,
  ];
};

/** Input file offset of the Mach-O slice a provider analyzes, if the target is one. */
export const machoTargetSliceOffset = (
  target: BinaryTarget,
): number | undefined =>
  target.format === "mach-o"
    ? 0
    : target.format === "mach-o-universal"
      ? target.universalSlice.offset
      : undefined;

/**
 * How a provider's program addresses relate to the analyzed slice. Only a
 * program REA created from exactly this slice's bytes, without caller-chosen
 * load options, is at the slice's declared VM addresses. Any other program
 * may be rebased, patched or decrypted; `reason` names that program and why.
 */
export type MachoProgramMapping =
  | { readonly kind: "declared" }
  | { readonly kind: "unknown"; readonly reason: string };

/** The encryption state of the analyzed slice could not be established. */
export const machoEncryptionUnknownLimitation = (reason: string): string =>
  `Encryption status of the analyzed Mach-O slice is unknown: ${reason}. Results may be derived from ciphertext.`;

// Segment and section records for mapping the ciphertext range to VM
// addresses. A slice past it keeps its status with file offsets only.
const MAPPING_RECORDS = 4096;

/**
 * Limitations that the analyzed slice's LC_ENCRYPTION_INFO(_64) state places
 * on results derived from its bytes. `read` covers the whole input file the
 * target names, so offsets are input file offsets. VM addresses are named
 * only for a program at the slice's declared mapping.
 */
export const machoTargetEncryptionLimitations = async (
  read: ReadAt,
  size: number,
  sliceOffset: number,
  mapping: MachoProgramMapping,
): Promise<string[]> => {
  const facts = await readMachoEncryption(read, size, MAPPING_RECORDS);
  if (facts.status === "not-mach-o")
    return [machoEncryptionUnknownLimitation("the input bytes are not Mach-O")];
  if (facts.status === "failed")
    return [
      machoEncryptionUnknownLimitation(
        `the load commands could not be read (${facts.failure.kind})`,
      ),
    ];
  const slice = facts.slices.find(
    (candidate) => candidate.container_file_offset === sliceOffset,
  );
  if (slice === undefined)
    return [
      machoEncryptionUnknownLimitation(
        `no slice starts at offset ${String(sliceOffset)}`,
      ),
    ];
  if (mapping.kind === "declared")
    return machoSliceEncryptionLimitations(slice);
  const limitations = machoSliceEncryptionLimitations(slice, {
    vmAddresses: false,
  });
  return slice.status === "encrypted"
    ? [
        ...limitations,
        `${mapping.reason}; whether its program memory still holds this ciphertext, and at which addresses, is unknown.`,
      ]
    : limitations;
};
