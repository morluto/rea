import type { PackageVerifierCommands } from "./lib/verify-package-commands.mjs";

export function verifyPackedBridge(input: {
  readonly tarball: string;
  readonly packedFiles: readonly string[];
  readonly commands: PackageVerifierCommands;
}): Promise<void>;
