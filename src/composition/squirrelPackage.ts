import type { SquirrelPackagePort } from "../ports/squirrel/SquirrelPackagePort.js";
import { SquirrelPackageService } from "../application/squirrel/SquirrelPackageService.js";
import { SquirrelPackageProvider } from "../squirrel/SquirrelPackageProvider.js";

export const createSquirrelPackageService = (): SquirrelPackageService => {
  const provider: SquirrelPackagePort = new SquirrelPackageProvider();
  return new SquirrelPackageService(provider);
};
