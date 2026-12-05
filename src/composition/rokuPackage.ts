import type { RokuPackagePort } from "../ports/roku/RokuPackagePort.js";
import { RokuPackageService } from "../application/roku/RokuPackageService.js";
import { RokuPackageProvider } from "../roku/RokuPackageProvider.js";

/** Compose read-only Roku package inspection without a device, execution, or network. */
export const createRokuPackageService = (): RokuPackageService => {
  const provider: RokuPackagePort = new RokuPackageProvider();
  return new RokuPackageService(provider);
};
