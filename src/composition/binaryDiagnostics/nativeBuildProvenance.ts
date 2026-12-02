import { NativeBuildProvenanceService } from "../../application/binaryDiagnostics/NativeBuildProvenanceService.js";
import { NativeBuildProvenanceProvider } from "../../native/provenance/NativeBuildProvenanceProvider.js";

/** Portable compiler, target-attribute and library-version inspection with no engine. */
export const createNativeBuildProvenanceService =
  (): NativeBuildProvenanceService =>
    new NativeBuildProvenanceService(new NativeBuildProvenanceProvider());
