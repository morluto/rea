import { PRODUCT_IDENTITY } from "../../src/identity.js";

export const ownedPackageCommand = [
  "npx",
  "-y",
  PRODUCT_IDENTITY.packageName,
  "mcp",
] as const;

const [command, ...args] = ownedPackageCommand;
export const ownedPackageRegistration = { command, args };
