import { FirmwareMmioService } from "../../application/binaryDiagnostics/FirmwareMmioService.js";
import { FirmwareMmioProvider } from "../../firmware/mmio/FirmwareMmioProvider.js";

/** Create the portable firmware MMIO access disassembly service. */
export const createFirmwareMmioService = (): FirmwareMmioService =>
  new FirmwareMmioService(new FirmwareMmioProvider());
