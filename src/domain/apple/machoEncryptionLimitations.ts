import type { BinaryTarget } from "../binaryTargetTypes.js";
import type { MachoSliceEncryption } from "./machoEncryption.js";
import { readMachoEncryption } from "./machoEncryptionReader.js";
import type { ReadAt } from "./machoLoadCommandReader.js";

const sliceName = (slice: MachoSliceEncryption): string =>
  slice.architecture === null
    ? `slice at offset ${slice.container_file_offset}`
    : `${slice.architecture} slice`;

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

export const machoTargetSliceOffset = (
  target: BinaryTarget,
): number | undefined =>
  target.format === "mach-o"
    ? 0
    : target.format === "mach-o-universal"
      ? target.universalSlice.offset
      : undefined;

export type MachoProgramInput =
  | { readonly kind: "rea-thin-image" }
  | { readonly kind: "rea-thin-image-unverified-base"; readonly engine: string }
  | { readonly kind: "rea-universal-container"; readonly engine: string }
  | { readonly kind: "other-program"; readonly reason: string };

const unestablishedMapping = (program: MachoProgramInput): string | undefined =>
  program.kind === "rea-thin-image"
    ? undefined
    : program.kind === "rea-thin-image-unverified-base"
      ? `${program.engine} loaded REA's thin image of this slice, but REA has not verified that ${program.engine} maps it at the slice's declared addresses`
      : program.kind === "rea-universal-container"
        ? `${program.engine} loaded the universal container and selected this slice itself`
        : program.reason;

export const machoProgramKeepsDeclaredAddresses = (
  target: BinaryTarget,
  program: MachoProgramInput,
): boolean =>
  machoTargetSliceOffset(target) !== undefined &&
  unestablishedMapping(program) === undefined;
const unestablishedSlice = (program: MachoProgramInput): string =>
  program.kind === "rea-universal-container"
    ? `${program.engine} loaded the universal container and selected a slice itself, and REA has not established which slice its program holds`
    : `${unestablishedMapping(program) ?? "REA did not create this program"}, and REA has not established which slice its program holds`;

export const machoEncryptionUnknownLimitation = (reason: string): string =>
  `Encryption status of the analyzed Mach-O slice is unknown: ${reason.replace(/\.+$/u, "")}. Results may be derived from ciphertext.`;

const MAPPING_RECORDS = Number.POSITIVE_INFINITY;

export const machoTargetEncryptionLimitations = async (
  read: ReadAt,
  size: number,
  sliceOffset: number,
  program: MachoProgramInput,
): Promise<string[]> => {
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
