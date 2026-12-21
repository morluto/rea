import { isLegacyRawLoad, rawLoadAddressFields } from "./rawBinary.js";
import { providerLanguageIdentity } from "./providerLanguage.js";
import type { BinaryTarget } from "./binaryTargetTypes.js";
import type { TargetSelectionInputs } from "./providerAlternativeRecovery.js";
import type { TargetFormatHint } from "./targetFormats.js";

const selectedFormat = (target: BinaryTarget): TargetFormatHint | undefined =>
  target.format === "dos-com" ||
  target.format === "gamecube-dol"
    ? target.format
    : target.format === "esp-flash-image" && target.espFlash.selected
      ? "esp-flash-image"
      : undefined;

export const targetSelectionInputs = (
  target: BinaryTarget,
): TargetSelectionInputs => {
  if (target.format === "raw-binary") {
    const { rawLoad } = target;
    return {
      format: target.format,
      ...(target.architecture === undefined
        ? {
            provider_language: providerLanguageIdentity(
              target.rawLoad.providerLanguage,
            ),
          }
        : { architecture: target.architecture }),
      ...(isLegacyRawLoad(rawLoad) ? {} : rawLoadAddressFields(rawLoad)),
      ...(rawLoad.entrySource.kind === "caller"
        ? { entry_point: rawLoad.entryPoint }
        : {}),
    };
  }
  const inputs: Record<string, string> = {};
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
