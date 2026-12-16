import type { PackageVerifierCommands } from "./verify-package-commands.mjs";

interface PackageManifest {
  name: string;
  version: string;
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
  scripts?: Record<string, string>;
  // npm manifests are extensible; preserve metadata outside this projection.
  [key: string]: unknown;
}

interface LockedPackage {
  version?: string;
  dev?: boolean;
  // Keep unmodified integrity, resolution, platform, and other lock-entry facts.
  [key: string]: unknown;
}

interface PackageLock {
  name: string;
  version: string;
  lockfileVersion: number;
  packages: Record<string, LockedPackage>;
  // Preserve other npm lock metadata rather than dropping unfamiliar fields.
  [key: string]: unknown;
}

export function pluginPackageMetadata<Manifest extends PackageManifest>(
  manifest: Manifest,
  lock: PackageLock,
): {
  packageJson: Omit<Manifest, "devDependencies" | "overrides" | "scripts"> & {
    bundleDependencies: string[];
    /** The source scripts without prepare, which an installed package never runs. */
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
