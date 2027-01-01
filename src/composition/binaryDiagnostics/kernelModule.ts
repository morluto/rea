import { KernelModuleService } from "../../application/binaryDiagnostics/KernelModuleService.js";
import { KernelModuleProvider } from "../../native/elf/KernelModuleProvider.js";

export const createKernelModuleService = (): KernelModuleService =>
  new KernelModuleService(new KernelModuleProvider());
