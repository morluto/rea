import { DebPackageService } from "../application/deb/DebPackageService.js";
import { DebPackageProvider } from "../deb/DebPackageProvider.js";

export const createDebPackageService = (): DebPackageService =>
  new DebPackageService(new DebPackageProvider());
