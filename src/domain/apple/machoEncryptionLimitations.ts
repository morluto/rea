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
 * What a provider's engine loaded for the analyzed slice. Only a thin image of
 * exactly this slice that REA handed to an engine known to map it at its
 * declared VM addresses, without caller-chosen load options, is established
 * there. An engine whose load base REA has not verified, an engine that
 * selected the slice from a universal container, and any program REA did not
 * create may use other addresses.
 */
export type MachoProgramInput =
  | { readonly kind: "rea-thin-image" }
  | { readonly kind: "rea-thin-image-unverified-base"; readonly engine: string }
  | { readonly kind: "rea-universal-container"; readonly engine: string }
  | { readonly kind: "other-program"; readonly reason: string };

/** Why a program's addresses are not the slice's declared VM addresses, or undefined when they are. */
const unestablishedMapping = (program: MachoProgramInput): string | undefined =>
  program.kind === "rea-thin-image"
    ? undefined
    : program.kind === "rea-thin-image-unverified-base"
      ? `${program.engine} loaded REA's thin image of this slice, but REA has not verified that ${program.engine} maps it at the slice's declared addresses`
      : program.kind === "rea-universal-container"
        ? `${program.engine} loaded the universal container and selected this slice itself`
        : program.reason;

/**
 * Whether a provider's program for a Mach-O target uses the analyzed slice's
 * declared, unrebased VM addresses. This is the one decision behind the
 * ciphertext VM ranges, Ghidra's LC_MAIN hint and a provider's
 * `imageDeclaredAddresses`; other targets have no such slice.
 */
export const machoProgramKeepsDeclaredAddresses = (
  target: BinaryTarget,
  program: MachoProgramInput,
): boolean =>
  machoTargetSliceOffset(target) !== undefined &&
  unestablishedMapping(program) === undefined;

/** Why the slice a program holds is unknown, for a file with several slices. */
const unestablishedSlice = (program: MachoProgramInput): string =>
  program.kind === "rea-universal-container"
    ? `${program.engine} loaded the universal container and selected a slice itself, and REA has not established which slice its program holds`
    : `${unestablishedMapping(program) ?? "REA did not create this program"}, and REA has not established which slice its program holds`;

/** The encryption state of the analyzed slice could not be established. */
export const machoEncryptionUnknownLimitation = (reason: string): string =>
  `Encryption status of the analyzed Mach-O slice is unknown: ${reason.replace(/\.+$/u, "")}. Results may be derived from ciphertext.`;

// Range mapping keeps no allowance of its own. Only the selected slice is
// mapped; its segment and section records are views into its load-command
// table, which the reader admits only within MAX_LOAD_COMMAND_BYTES, and the
// result is one limitation naming the mapped fragments; neither grows past
// what that slice's admitted header (`ncmds`, `sizeofcmds`) already bounds.
const MAPPING_RECORDS = Number.POSITIVE_INFINITY;

/**
 * Limitations that the analyzed slice's LC_ENCRYPTION_INFO(_64) state places
 * on results derived from its bytes. `read` covers the whole input file the
 * target names, so offsets are input file offsets. VM addresses are named
 * only for a program established at the slice's declared addresses.
 */
export const machoTargetEncryptionLimitations = async (
  read: ReadAt,
  size: number,
  sliceOffset: number,
  program: MachoProgramInput,
): Promise<string[]> => {
  // Other slices are read for their status alone; only the selected slice
  // retains segments and maps its range.
  const facts = await readMachoEncryption(
    read,
    size,
    MAPPING_RECORDS,
    sliceOffset,
  );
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
  const unestablished = unestablishedMapping(program);
  if (unestablished === undefined)
    return machoSliceEncryptionLimitations(slice);
  const limitations = machoSliceEncryptionLimitations(slice, {
    vmAddresses: false,
  });
  // Only REA's thin image of the selected slice, or a file with one slice,
  // establishes which slice the program holds.
  if (
    facts.slices.length === 1 ||
    program.kind === "rea-thin-image-unverified-base"
  )
    return slice.status === "encrypted"
      ? [
          ...limitations,
          `${unestablished}; whether its program memory still holds this ciphertext, and at which addresses, is unknown.`,
        ]
      : limitations;
  // The ranges stay facts about the input file; which slice the engine's
  // program holds is unknown.
  const unplain = facts.slices.filter(
    (candidate) =>
      candidate.status !== "not-encrypted" && candidate.status !== "absent",
  );
  return unplain.length === 0
    ? limitations
    : [
        ...limitations,
        machoEncryptionUnknownLimitation(
          `${unestablishedSlice(program)}; ${unplain.map((candidate) => `the ${sliceName(candidate)} is ${candidate.status}`).join(", ")}`,
        ),
      ];
};
