import { EspNvsService } from "../../application/binaryDiagnostics/EspNvsService.js";
import { EspNvsProvider } from "../../firmware/espNvs/EspNvsProvider.js";

export const createEspNvsService = (): EspNvsService =>
  new EspNvsService(new EspNvsProvider());
