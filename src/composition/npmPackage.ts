import type { NpmPackagePort } from "../ports/npm/NpmPackagePort.js";
import { NpmPackageService } from "../application/npm/NpmPackageService.js";
import { NpmPackageProvider } from "../npm/NpmPackageProvider.js";

export const createNpmPackageService = (): NpmPackageService => {
  const provider: NpmPackagePort = new NpmPackageProvider();
  return new NpmPackageService(provider);
};
