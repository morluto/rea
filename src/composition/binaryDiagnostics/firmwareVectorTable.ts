import { FirmwareVectorTableService } from "../../application/binaryDiagnostics/FirmwareVectorTableService.js";
import { FirmwareVectorTableProvider } from "../../firmware/vectorTable/FirmwareVectorTableProvider.js";

export const createFirmwareVectorTableService =
  (): FirmwareVectorTableService =>
    new FirmwareVectorTableService(new FirmwareVectorTableProvider());
