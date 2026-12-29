import { PdbService } from "../../application/binaryDiagnostics/PdbService.js";
import { PdbProvider } from "../../native/pdb/PdbProvider.js";

export const createPdbService = (): PdbService =>
  new PdbService(new PdbProvider());
