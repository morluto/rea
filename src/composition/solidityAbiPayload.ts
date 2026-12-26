import { SolidityAbiPayloadService } from "../application/evm/SolidityAbiPayloadService.js";
import { SolidityAbiPayloadProvider } from "../evm/SolidityAbiPayloadProvider.js";

export const createSolidityAbiPayloadService = (): SolidityAbiPayloadService =>
  new SolidityAbiPayloadService(new SolidityAbiPayloadProvider());
