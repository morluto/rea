import { KernelSymbolsService } from "../../application/binaryDiagnostics/KernelSymbolsService.js";
import { KernelSymbolsProvider } from "../../native/kernel/KernelSymbolsProvider.js";

export const createKernelSymbolsService = (): KernelSymbolsService =>
  new KernelSymbolsService(new KernelSymbolsProvider());
