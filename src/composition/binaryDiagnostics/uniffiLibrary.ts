import { UniffiLibraryService } from "../../application/binaryDiagnostics/UniffiLibraryService.js";
import { UniffiLibraryProvider } from "../../native/uniffi/UniffiLibraryProvider.js";

export const createUniffiLibraryService = (): UniffiLibraryService =>
  new UniffiLibraryService(new UniffiLibraryProvider());
