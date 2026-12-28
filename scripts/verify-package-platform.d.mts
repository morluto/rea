import type { PackageVerifierCommands } from "./lib/package-command-owner.mjs";

export function assertLinuxPackageProviderFailure(execution: {
  readonly status: number | null;
  readonly stdout: string;
}): void;

export function verifyPackagePlatform(input: {
  readonly commands: Pick<PackageVerifierCommands, "run" | "runWithStatus">;
  readonly cli: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
}): Promise<void>;
