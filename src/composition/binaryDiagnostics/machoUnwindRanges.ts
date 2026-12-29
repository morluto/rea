import { MachoUnwindRangesService } from "../../application/binaryDiagnostics/MachoUnwindRangesService.js";
import { MachoUnwindRangesProvider } from "../../native/apple/MachoUnwindRangesProvider.js";

export const createMachoUnwindRangesService = (): MachoUnwindRangesService =>
  new MachoUnwindRangesService(new MachoUnwindRangesProvider());
