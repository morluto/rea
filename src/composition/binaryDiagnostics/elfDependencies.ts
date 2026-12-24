import { ElfDependenciesService } from "../../application/binaryDiagnostics/ElfDependenciesService.js";
import { ElfDependenciesProvider } from "../../native/elf/ElfDependenciesProvider.js";

export const createElfDependenciesService = (): ElfDependenciesService =>
  new ElfDependenciesService(new ElfDependenciesProvider());
