import { VisualBasicService } from "../../application/binaryDiagnostics/VisualBasicService.js";
import { VisualBasicProvider } from "../../native/pe/VisualBasicProvider.js";

/** Portable VB5/VB6 structure reader with no engine. */
export const createVisualBasicService = (): VisualBasicService =>
  new VisualBasicService(new VisualBasicProvider());
