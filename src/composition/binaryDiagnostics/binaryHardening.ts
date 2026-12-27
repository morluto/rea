import { BinaryHardeningService } from "../../application/binaryDiagnostics/BinaryHardeningService.js";
import { BinaryHardeningProvider } from "../../native/hardening/BinaryHardeningProvider.js";

export const createBinaryHardeningService = (): BinaryHardeningService =>
  new BinaryHardeningService(new BinaryHardeningProvider());
