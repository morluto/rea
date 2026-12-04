import { DelphiBinaryService } from "../../application/binaryDiagnostics/DelphiBinaryService.js";
import { DelphiBinaryProvider } from "../../native/delphi/DelphiBinaryProvider.js";

/** Portable Delphi and C++Builder RTTI and form reader with no engine. */
export const createDelphiBinaryService = (): DelphiBinaryService =>
  new DelphiBinaryService(new DelphiBinaryProvider());
