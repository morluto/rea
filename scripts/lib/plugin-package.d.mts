import type { PackageVerifierCommands } from "./verify-package-commands.mjs";

interface PackageManifest {
  name: string;
  version: string;
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
  scripts?: Record<string, string>;
  [key: string]: unknown;
}

interface LockedPackage {
  version?: string;
  dev?: boolean;
  [key: string]: unknown;
}

interface PackageLock {
  name: string;
  version: string;
  lockfileVersion: number;
  packages: Record<string, LockedPackage>;
  [key: string]: unknown;
}

export function pluginPackageMetadata<Manifest extends PackageManifest>(
  manifest: Manifest,
  lock: PackageLock,
): {
  packageJson: Omit<Manifest, "devDependencies" | "overrides" | "scripts"> & {
    bundleDependencies: string[];
    scripts?: Omit<NonNullable<Manifest["scripts"]>, "prepare">;
  };
  shrinkwrap: PackageLock;
};

export interface PluginPlatformPackage {
  name: string;
  path: string;
  version: string;
  integrity: string;
}

export function pluginPlatformPackages(
  shrinkwrap: PackageLock,
): PluginPlatformPackage[];

export function packPluginPlatforms(
  packages: readonly PluginPlatformPackage[],
  directory: string,
  commands: Pick<PackageVerifierCommands, "execNpm">,
): Promise<{ path: string; filename: string }[]>;

export function extractPluginPlatforms(
  archives: readonly { path: string; filename: string }[],
  directory: string,
  stagingDirectory: string,
  commands: Pick<PackageVerifierCommands, "exec">,
): Promise<void>;
