import type { PackageVerifierCommands } from "./lib/package-command-owner.mjs";

export interface SetupHostFacts {
  readonly platform: NodeJS.Platform;
  readonly linuxDistribution?: {
    readonly hopperSetupSupported: boolean;
  };
}

export function packageSetupSupport(
  checks:
    | readonly { readonly name: string; readonly ok: boolean }[]
    | undefined,
  host: SetupHostFacts,
): {
  supportedSetupHost: boolean;
  hopperReadinessRequired: boolean;
  hopperSetupSupported: boolean | undefined;
};

export function verifyPackageDiscovery(input: {
  readonly commands: Pick<PackageVerifierCommands, "run" | "runWithStatus">;
  readonly cli: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}): Promise<{
  supportedSetupHost: boolean;
  hopperSetupSupported: boolean | undefined;
}>;
