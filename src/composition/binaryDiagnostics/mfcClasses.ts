import { MfcClassesService } from "../../application/binaryDiagnostics/MfcClassesService.js";
import { MfcClassesProvider } from "../../native/pe/MfcClassesProvider.js";

export const createMfcClassesService = (): MfcClassesService =>
  new MfcClassesService(new MfcClassesProvider());
