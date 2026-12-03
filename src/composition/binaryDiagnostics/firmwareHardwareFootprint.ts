import { FirmwareHardwareFootprintService } from "../../application/binaryDiagnostics/FirmwareHardwareFootprintService.js";
import { FirmwareHardwareFootprintProvider } from "../../firmware/hardwareFootprint/FirmwareHardwareFootprintProvider.js";

/** Default composition of the single-pass bare-metal hardware footprint triage service. */
export const createFirmwareHardwareFootprintService =
  (): FirmwareHardwareFootprintService =>
    new FirmwareHardwareFootprintService(
      new FirmwareHardwareFootprintProvider(),
    );
