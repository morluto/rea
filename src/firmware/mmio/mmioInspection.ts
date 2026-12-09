import type { FirmwareMmioReport } from "../../domain/firmware/firmwareMmio.js";
import type { StableArtifactSnapshot } from "../../resources/index.js";

export const OPERATION = "inspect_firmware_mmio";

/** Facts an in-flight MMIO inspection has established, kept for failure reports. */
export interface MmioInspectionProgress {
  observed?:
    | StableArtifactSnapshot
    | { readonly sha256: string; readonly bytes: number };
  completed?: FirmwareMmioReport;
}
