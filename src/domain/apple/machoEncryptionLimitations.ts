import type { MachoSliceEncryption } from "./machoEncryption.js";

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
