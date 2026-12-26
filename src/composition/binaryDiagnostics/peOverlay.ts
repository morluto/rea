import { PeOverlayService } from "../../application/binaryDiagnostics/PeOverlayService.js";
import { PeOverlayProvider } from "../../native/pe/PeOverlayProvider.js";

export const createPeOverlayService = (): PeOverlayService =>
  new PeOverlayService(new PeOverlayProvider());
