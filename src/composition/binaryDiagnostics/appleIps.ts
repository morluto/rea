import { AppleIpsService } from "../../application/binaryDiagnostics/AppleIpsService.js";
import { AppleIpsProvider } from "../../native/apple/AppleIpsProvider.js";

export const createAppleIpsService = (): AppleIpsService =>
  new AppleIpsService(new AppleIpsProvider());
