import { PeRichHeaderService } from "../../application/binaryDiagnostics/PeRichHeaderService.js";
import { PeRichHeaderProvider } from "../../native/pe/PeRichHeaderProvider.js";

export const createPeRichHeaderService = (): PeRichHeaderService =>
  new PeRichHeaderService(new PeRichHeaderProvider());
