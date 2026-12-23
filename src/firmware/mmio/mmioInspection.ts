import type { FirmwareMmioReport } from "../../domain/firmware/firmwareMmio.js";
import type { StableArtifactSnapshot } from "../../resources/index.js";

export const OPERATION = "inspect_firmware_mmio";

export interface MmioInspectionProgress {
  observed?:
    | StableArtifactSnapshot
    | { readonly sha256: string; readonly bytes: number };
  completed?: FirmwareMmioReport;
}
