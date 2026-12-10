import { PRODUCT_IDENTITY } from "../../src/identity.js";

/** A fixture registration whose ownership does not depend on the test host's PATH. */
export const ownedPackageCommand = [
  "npx",
  "-y",
  PRODUCT_IDENTITY.packageName,
  "mcp",
] as const;

const [command, ...args] = ownedPackageCommand;
export const ownedPackageRegistration = { command, args };
