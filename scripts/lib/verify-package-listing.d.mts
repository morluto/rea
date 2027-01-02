import type { PackageVerifierCommands } from "./verify-package-commands.mjs";

export function parseTarListing(stdout: string): readonly string[];

export function extractPackageFiles(input: {
  readonly commands: Pick<PackageVerifierCommands, "exec">;
  readonly tarball: string;
  readonly extractionRoot: string;
  readonly extractPlugin: boolean;
  readonly platform?: NodeJS.Platform;
}): Promise<readonly string[]>;
