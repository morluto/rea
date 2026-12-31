import { isLegacyRawLoad, rawLoadAddressFields } from "./rawBinary.js";
import type { BinaryTarget } from "./binaryTargetTypes.js";
import type { TargetSelectionInputs } from "./providerAlternativeRecovery.js";
import type { TargetFormatHint } from "./targetFormats.js";

const selectedFormat = (target: BinaryTarget): TargetFormatHint | undefined =>
  target.format === "dos-com" ||
  target.format === "raw-binary" ||
  target.format === "gamecube-dol"
    ? target.format
    : target.format === "esp-flash-image" && target.espFlash.selected
      ? "esp-flash-image"
      : undefined;

export const targetSelectionInputs = (
  target: BinaryTarget,
): TargetSelectionInputs => ({
  ...loadSelectionInputs(target),
  ...(target.functionBounds === undefined
    ? {}
    : {
        function_bounds_path: target.functionBounds.path,
        ...(target.functionBounds.only ? { function_bounds_only: true } : {}),
      }),
});

const loadSelectionInputs = (target: BinaryTarget): TargetSelectionInputs => {
  if (target.format === "intel-hex-program") {
    const { variant, vectorAddress } = target.intelHex.selection;
    return {
      format: target.format,
      architecture: target.architecture,
      architecture_variant: variant,
      vector_table_address: `0x${vectorAddress.toString(16)}`,
    };
  }
  const inputs: Record<string, string> = {};
  if (target.format === "raw-binary") {
    const { rawLoad } = target;
    inputs.format = "raw-binary";
    inputs.architecture = target.architecture;
    return {
      ...inputs,
      ...(isLegacyRawLoad(rawLoad) ? {} : rawLoadAddressFields(rawLoad)),
      ...(rawLoad.entrySource.kind === "caller"
        ? { entry_point: rawLoad.entryPoint }
        : {}),
    };
  }
  const format = selectedFormat(target);
  if (format === undefined) return inputs;
  inputs.format = format;
  if (target.format === "gamecube-dol") inputs.entry_point = target.entryPoint;
  if (target.format === "esp-flash-image") {
    if (target.espFlash.flashOffset !== null)
      inputs.flash_offset = `0x${target.espFlash.flashOffset.toString(16)}`;
    if (target.espFlash.partitionTableOffset !== null)
      inputs.partition_table_offset = `0x${target.espFlash.partitionTableOffset.toString(16)}`;
  }
  return inputs;
};
