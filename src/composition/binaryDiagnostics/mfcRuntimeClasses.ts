import { MfcRuntimeClassesService } from "../../application/binaryDiagnostics/MfcRuntimeClassesService.js";
import { MfcRuntimeClassesProvider } from "../../native/pe/MfcRuntimeClassesProvider.js";

export const createMfcRuntimeClassesService = (): MfcRuntimeClassesService =>
  new MfcRuntimeClassesService(new MfcRuntimeClassesProvider());
