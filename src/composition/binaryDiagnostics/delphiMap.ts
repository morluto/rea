import { DelphiMapService } from "../../application/binaryDiagnostics/DelphiMapService.js";
import { DelphiMapProvider } from "../../native/debugMap/DelphiMapProvider.js";

export const createDelphiMapService = (): DelphiMapService =>
  new DelphiMapService(new DelphiMapProvider());
