import type { VsixPackagePort } from "../ports/vsix/VsixPackagePort.js";
import { VsixPackageService } from "../application/vsix/VsixPackageService.js";
import { VsixPackageProvider } from "../vsix/VsixPackageProvider.js";

export const createVsixPackageService = (): VsixPackageService => {
  const provider: VsixPackagePort = new VsixPackageProvider();
  return new VsixPackageService(provider);
};
