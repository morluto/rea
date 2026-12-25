import type {
  PackageVerifierCommands,
  PackageVerifierWorkspace,
} from "./package-command-owner.mjs";

export { createPackageVerifierCommands } from "./package-command-owner.mjs";
export type {
  PackageVerifierCommands,
  PackageVerifierWorkspace,
} from "./package-command-owner.mjs";

export function withPackageVerifierCommands<T>(
  workspace: PackageVerifierWorkspace,
  operation: (commands: PackageVerifierCommands) => T | Promise<T>,
): Promise<T>;
