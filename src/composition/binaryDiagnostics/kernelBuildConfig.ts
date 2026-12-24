import { KernelBuildConfigService } from "../../application/binaryDiagnostics/KernelBuildConfigService.js";
import { KernelBuildConfigProvider } from "../../native/elf/KernelBuildConfigProvider.js";

export const createKernelBuildConfigService = (): KernelBuildConfigService =>
  new KernelBuildConfigService(new KernelBuildConfigProvider());
