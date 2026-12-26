import { isLegacyRawLoad, rawLoadAddressFields } from "./rawBinary.js";
import type {
  BinaryTarget,
  EspFlashTargetSelection,
} from "./binaryTargetTypes.js";
import { hexLiteral } from "./hexLiteral.js";
import type { JsonValue } from "./jsonValue.js";

export type TargetSelectionInputs = Readonly<Record<string, JsonValue>>;

const espFlashInputs = ({
  flashOffset,
  partitionTableOffset,
}: EspFlashTargetSelection) => ({
  ...(flashOffset === null ? {} : { flash_offset: hexLiteral(flashOffset) }),
  ...(partitionTableOffset === null
    ? {}
    : { partition_table_offset: hexLiteral(partitionTableOffset) }),
});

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
  const { format } = target;
  if (target.format === "raw-binary") {
    const { rawLoad } = target;
    return {
      format,
      architecture: target.architecture,
      ...(isLegacyRawLoad(rawLoad) ? {} : rawLoadAddressFields(rawLoad)),
      ...(rawLoad.entrySource.kind === "caller"
        ? { entry_point: rawLoad.entryPoint }
        : {}),
    };
  }
  if (target.format === "gamecube-dol")
    return { format, entry_point: target.entryPoint };
  if (target.format === "dos-com") return { format };
  if (target.format === "esp-app-program")
    return {
      format,
      occurrence_id: target.espApp.occurrence_id,
      chip: target.espApp.chip.target,
      ...espFlashInputs(target.espFlash),
    };
  if (target.format === "esp-flash-image" && target.espFlash.selected)
    return { format, ...espFlashInputs(target.espFlash) };
  return {};
};
