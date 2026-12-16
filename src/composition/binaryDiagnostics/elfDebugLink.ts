import { ElfDebugLinkService } from "../../application/binaryDiagnostics/ElfDebugLinkService.js";
import { ElfDebugLinkProvider } from "../../native/elf/ElfDebugLinkProvider.js";

export const createElfDebugLinkService = (): ElfDebugLinkService =>
  new ElfDebugLinkService(new ElfDebugLinkProvider());
