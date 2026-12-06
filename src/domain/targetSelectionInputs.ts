import type { BinaryTarget } from "./binaryTargetTypes.js";
import type { TargetSelectionInputs } from "./providerAlternativeRecovery.js";
import type { TargetFormatHint } from "./targetFormats.js";

/** A format the caller had to select; absent when admission detected it. */
const selectedFormat = (target: BinaryTarget): TargetFormatHint | undefined =>
  target.format === "dos-com" ||
  target.format === "raw-binary" ||
  target.format === "gamecube-dol"
    ? target.format
    : target.format === "esp-flash-image" && target.espFlash.selected
      ? "esp-flash-image"
      : undefined;

/**
 * The caller-selected `open_binary` inputs that reopen `target` as it was
 * analyzed, in the field vocabulary the contract admits. A target whose
 * format and placement were all detected needs none: reopening its path alone
 * detects them again. Values come from the target's admitted facts, so a
 * reopened target keeps the identity the refusal was for rather than a fresh
 * interpretation of its header.
 */
export const targetSelectionInputs = (
  target: BinaryTarget,
): TargetSelectionInputs => {
  const inputs: Record<string, string> = {};
  if (target.format === "raw-binary") {
    const { rawLoad } = target;
    inputs.format = "raw-binary";
    // Admission requires both, and neither is recoverable from the bytes.
    inputs.architecture = target.architecture;
    inputs.entry_point = rawLoad.entryPoint;
    if (rawLoad.baseAddress !== rawLoad.entryPoint)
      inputs.base_address = rawLoad.baseAddress;
    if (rawLoad.architectureVariant !== undefined)
      inputs.architecture_variant = rawLoad.architectureVariant;
    if (rawLoad.entrySource.kind === "vector-table")
      inputs.vector_table_address = rawLoad.entrySource.address;
    return inputs;
  }
  const format = selectedFormat(target);
  if (format === undefined) return inputs;
  inputs.format = format;
  if (target.format === "gamecube-dol") inputs.entry_point = target.entryPoint;
  if (target.format === "esp-flash-image") {
    // The contract admits flash addresses as `0x`hex text; null means the
    // dump starts at flash address 0 / the table is scanned for.
    if (target.espFlash.flashOffset !== null)
      inputs.flash_offset = `0x${target.espFlash.flashOffset.toString(16)}`;
    if (target.espFlash.partitionTableOffset !== null)
      inputs.partition_table_offset = `0x${target.espFlash.partitionTableOffset.toString(16)}`;
  }
  return inputs;
};
