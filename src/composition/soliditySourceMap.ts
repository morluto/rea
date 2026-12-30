import { SoliditySourceMapService } from "../application/evm/SoliditySourceMapService.js";
import { SoliditySourceMapProvider } from "../evm/SoliditySourceMapProvider.js";

export const createSoliditySourceMapService = (): SoliditySourceMapService =>
  new SoliditySourceMapService(new SoliditySourceMapProvider());
