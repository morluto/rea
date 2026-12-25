import {
  parseMachoLayout,
  type MachoLayout,
} from "../domain/apple/appleMachoSelection.js";
import {
  selectMachoSlice,
  type AdmittedMachoSlice,
  type MachoSliceSelectionRefusal,
} from "../domain/apple/machoSliceSelection.js";
import { readFailureError } from "../resources/index.js";

export class MachoSliceRefused extends Error {
  constructor(readonly refusal: MachoSliceSelectionRefusal) {
    super(refusal.message);
  }
}

export const layoutFor = (
  bytes: Buffer,
  architecture: string,
  slice?: AdmittedMachoSlice,
): MachoLayout => {
  const selected = selectMachoSlice(bytes, {
    mode: "admitted",
    architecture,
    slice,
  });
  if (selected.ok) return parseMachoLayout(bytes, selected.value);
  if (selected.error.kind === "target")
    throw readFailureError(selected.error.failure);
  throw new MachoSliceRefused(selected.error);
};
