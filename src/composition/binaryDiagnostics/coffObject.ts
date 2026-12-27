import { CoffObjectService } from "../../application/binaryDiagnostics/CoffObjectService.js";
import { CoffObjectProvider } from "../../native/coff/CoffObjectProvider.js";

export const createCoffObjectService = (): CoffObjectService =>
  new CoffObjectService(new CoffObjectProvider());
