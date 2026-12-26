import { ElfNotesService } from "../../application/binaryDiagnostics/ElfNotesService.js";
import { ElfNotesProvider } from "../../native/elf/ElfNotesProvider.js";

export const createElfNotesService = (): ElfNotesService =>
  new ElfNotesService(new ElfNotesProvider());
