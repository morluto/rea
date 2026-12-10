import { UniffiLibraryService } from "../../application/binaryDiagnostics/UniffiLibraryService.js";
import { UniffiLibraryProvider } from "../../native/uniffi/UniffiLibraryProvider.js";

/** Portable UniFFI interface recovery that never loads or calls the library. */
export const createUniffiLibraryService = (): UniffiLibraryService =>
  new UniffiLibraryService(new UniffiLibraryProvider());
