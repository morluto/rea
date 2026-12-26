import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { realpath, stat } from "node:fs/promises";
import { homeDirectoryFromEnvironment } from "../config/homeDirectory.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { withinLexicalDirectory } from "../filesystem/cacheDirectory.js";
import { join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { lt, valid } from "semver";

import { PRODUCT_IDENTITY } from "../identity.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { err, ok, type Result } from "../domain/result.js";
import { safeParseJson } from "../domain/safeJson.js";
import {
  GLOBAL_NPM_OPTIONS,
  updateInstallCommand,
  type BunInstallation,
  type NpmInstallation,
  type ReleaseLookupFailure,
  type UpdateHost,
  type UpdateInstallation,
} from "./Update.js";
import { planIntegrationMaintenance } from "./UpdateMaintenance.js";
import { withoutPackageRunnerIdentity } from "./ClientRegistrationIdentity.js";
import { fridaBindingReadiness } from "../frida/FridaBindingReadiness.js";
import { UpdateCommandRunner } from "./UpdateCommandRunner.js";
import { errorMessage } from "../kernel/errorMessage.js";

export interface NpmInstallationHost {
  canonicalPath(path: string): Promise<string>;
  globalRoot(): Promise<string>;
  globalPrefix(): Promise<string>;
}

export interface BunInstallationHost {
  canonicalPath(path: string): Promise<string>;
  isFile(path: string): Promise<boolean>;
}

export const detectNpmInstallation = async (
  packageRoot: string,
  host: NpmInstallationHost,
): Promise<NpmInstallation | undefined> => {
  try {
    const canonicalPackageRoot = await host.canonicalPath(packageRoot);
    const npmRoot = await host.globalRoot();
    const globalPackageRoot = await host.canonicalPath(
      resolve(npmRoot, PRODUCT_IDENTITY.packageName),
    );
    if (canonicalPackageRoot !== globalPackageRoot) return undefined;

    const prefix = await host.globalPrefix();
    return prefix.length === 0
      ? undefined
      : { manager: "npm", prefix, packageRoot: canonicalPackageRoot };
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};

const nonemptyEnvironment = (value: string | undefined): string | undefined =>
  value === undefined || value.length === 0 ? undefined : value;

export const bunGlobalDirectory = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string => {
  const explicit = nonemptyEnvironment(environment.BUN_INSTALL_GLOBAL_DIR);
  if (explicit !== undefined) return absoluteCallerPath(explicit);
  const installRoot = nonemptyEnvironment(environment.BUN_INSTALL);
  if (installRoot !== undefined)
    return resolve(installRoot, "install", "global");
  const cacheRoot =
    nonemptyEnvironment(environment.XDG_CACHE_HOME) ??
    homeDirectoryFromEnvironment(environment, platform);
  return resolve(cacheRoot, ".bun", "install", "global");
};

export const detectBunInstallation = async (
  packageRoot: string,
  globalDirectory: string,
  host: BunInstallationHost,
): Promise<BunInstallation | undefined> => {
  try {
    const canonicalPackageRoot = await host.canonicalPath(packageRoot);
    const canonicalGlobalDirectory = await host.canonicalPath(globalDirectory);
    const globalPackageRoot = await host.canonicalPath(
      join(
        canonicalGlobalDirectory,
        "node_modules",
        PRODUCT_IDENTITY.packageName,
      ),
    );
    if (
      canonicalPackageRoot !== globalPackageRoot ||
      !(await host.isFile(join(canonicalGlobalDirectory, "package.json")))
    )
      return undefined;
    return {
      manager: "bun",
      globalDirectory: canonicalGlobalDirectory,
      packageRoot: canonicalPackageRoot,
    };
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};

const INVALID_NPM_RELEASE_METADATA =
  "Invalid npm release metadata: expected a version string or a single-element version array.";

const BUN_LATEST_VERSION_COMMAND: readonly string[] = [
  "bun",
  "info",
  PRODUCT_IDENTITY.packageName,
  "dist-tags.latest",
  "--json",
];

const npmLatestVersionCommand = (
  installation: NpmInstallation | undefined,
): readonly string[] => [
  "npm",
  "view",
  ...GLOBAL_NPM_OPTIONS,
  ...(installation === undefined ? [] : ["--prefix", installation.prefix]),
  PRODUCT_IDENTITY.packageSpecifier,
  "dist-tags.latest",
  "--json",
  "--fetch-retries=0",
  "--fetch-timeout=10000",
];

const parseNpmLatestVersion = (metadata: string): Result<string, string> => {
  const decoded = safeParseJson(metadata);
  if (!decoded.ok) return decoded;
  const { value } = decoded;
  const version = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return typeof version === "string" && version.length > 0
    ? ok(version)
    : err(INVALID_NPM_RELEASE_METADATA);
};

const npmReleaseLookup = (
  response: Result<string, string>,
): Result<string, ReleaseLookupFailure> => {
  if (!response.ok) return err({ kind: "unavailable", detail: response.error });
  const parsed = parseNpmLatestVersion(response.value);
  return parsed.ok
    ? ok(parsed.value)
    : err({ kind: "invalid-metadata", detail: parsed.error });
};

const isFile = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch (cause: unknown) {
    void cause;
    return false;
  }
};

const packageManagerContext = (
  installation: UpdateInstallation | undefined,
  environment: Readonly<NodeJS.ProcessEnv>,
): {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly workingDirectory: string | undefined;
} =>
  installation?.manager === "bun"
    ? {
        environment: {
          ...environment,
          BUN_INSTALL_GLOBAL_DIR: installation.globalDirectory,
        },
        workingDirectory: installation.globalDirectory,
      }
    : { environment, workingDirectory: undefined };

const installedScript = (installation: UpdateInstallation) =>
  join(installation.packageRoot, "scripts", "rea.mjs");

const packageInstaller = (
  commands: UpdateCommandRunner,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Pick<UpdateHost, "installVersion" | "installedVersion"> => {
  const windowsNpm = (installation: UpdateInstallation) =>
    platform === "win32" && installation.manager === "npm"
      ? installation
      : undefined;
  return {
    installVersion: async (installation, version, output) => {
      const npm = windowsNpm(installation);
      if (npm !== undefined) {
        let executable: string;
        try {
          executable = await realpath(process.execPath);
        } catch (cause: unknown) {
          return err({ kind: "node-path", detail: errorMessage(cause) });
        }
        if (
          withinLexicalDirectory(
            executable.toLowerCase(),
            npm.packageRoot.toLowerCase(),
            platform,
          )
        )
          return err({ kind: "package-runtime" });
      }
      const context = packageManagerContext(installation, environment);
      const result = await commands.runInstall(
        updateInstallCommand(installation, version),
        context.environment,
        output,
        context.workingDirectory,
      );
      return result.ok
        ? ok(undefined)
        : err({ kind: "command", detail: result.error });
    },
    installedVersion: async (installation) => {
      const npm = windowsNpm(installation);
      const result = await commands.runProbe(
        npm !== undefined
          ? [win32.join(npm.prefix, "rea.cmd"), "--version"]
          : [process.execPath, installedScript(installation), "--version"],
        environment,
      );
      return result.ok ? result : err(result.error.detail);
    },
  };
};

export const systemUpdateHost = (
  packageRoot = fileURLToPath(new URL("../..", import.meta.url)),
  home: string | undefined = undefined,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): UpdateHost => {
  const resources = new ArtifactResourceScope();
  const commands = new UpdateCommandRunner();
  const requireOutput = async (command: readonly string[]): Promise<string> => {
    const result = await commands.runProbe(command, environment);
    if (!result.ok) throw new Error(result.error.detail);
    return result.value;
  };
  return {
    installation: async () => {
      if (
        platform === "linux" &&
        posix.normalize(packageRoot).startsWith("/nix/store/")
      )
        return { manager: "nix" };
      return (
        (await detectBunInstallation(
          packageRoot,
          bunGlobalDirectory(environment, platform),
          { canonicalPath: realpath, isFile },
        )) ??
        detectNpmInstallation(packageRoot, {
          canonicalPath: realpath,
          globalRoot: () =>
            requireOutput(["npm", "root", ...GLOBAL_NPM_OPTIONS]),
          globalPrefix: () =>
            requireOutput(["npm", "prefix", ...GLOBAL_NPM_OPTIONS]),
        })
      );
    },
    latestVersion: async (installation) => {
      const context = packageManagerContext(installation, environment);
      if (installation?.manager === "bun") {
        const version = await commands.runProbe(
          ["bun", "--version"],
          context.environment,
          "structured",
          context.workingDirectory,
        );
        if (!version.ok)
          return err({
            kind: "package-manager-unavailable",
            manager: "bun",
            detail: version.error.detail,
          });
        const bunVersion = valid(version.value);
        if (bunVersion === null || lt(bunVersion, "1.2.17"))
          return err({
            kind: "unsupported-package-manager",
            detail: `REA updates for Bun global installations require Bun 1.2.17 or later; bun --version returned ${JSON.stringify(version.value)}. Upgrade Bun manually, then rerun rea update.`,
          });
      }
      const result = await commands.runProbe(
        installation?.manager === "bun"
          ? BUN_LATEST_VERSION_COMMAND
          : npmLatestVersionCommand(installation),
        context.environment,
        "structured",
        context.workingDirectory,
      );
      if (!result.ok && result.error.kind === "launch")
        return err({
          kind: "package-manager-unavailable",
          manager: installation?.manager ?? "npm",
          detail: result.error.detail,
        });
      return npmReleaseLookup(result.ok ? result : err(result.error.detail));
    },
    ...packageInstaller(commands, environment, platform),
    optionalProviderReadiness: async (installation) => [
      await fridaBindingReadiness(
        installation.packageRoot,
        installation.manager,
        withoutPackageRunnerIdentity(environment, platform),
      ),
    ],
    planMaintenance: (installation) =>
      planIntegrationMaintenance(
        home ?? homeDirectoryFromEnvironment(environment, platform),
        installedScript(installation),
        environment,
        async (command) => {
          const result = await commands.runProbe(command, environment);
          return result.ok ? result : err(result.error.detail);
        },
        { platform, resources },
      ),
    close: async () => {
      const results = await Promise.allSettled([
        commands.close(),
        resources.close(),
      ]);
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [errorMessage(result.reason)] : [],
      );
      return failures.length === 0
        ? undefined
        : `Update resource cleanup failed: ${failures.join("; ")}`;
    },
  };
};
