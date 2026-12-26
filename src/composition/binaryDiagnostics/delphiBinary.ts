import { DelphiBinaryService } from "../../application/binaryDiagnostics/DelphiBinaryService.js";
import { DelphiBinaryProvider } from "../../native/delphi/DelphiBinaryProvider.js";

export const createDelphiBinaryService = (): DelphiBinaryService =>
  new DelphiBinaryService(new DelphiBinaryProvider());
