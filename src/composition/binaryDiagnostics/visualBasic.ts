import { VisualBasicService } from "../../application/binaryDiagnostics/VisualBasicService.js";
import { VisualBasicProvider } from "../../native/pe/VisualBasicProvider.js";

export const createVisualBasicService = (): VisualBasicService =>
  new VisualBasicService(new VisualBasicProvider());
