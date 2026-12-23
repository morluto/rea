import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { valid } from "semver";
import { z } from "zod";

import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { isEnoentError } from "./ClientConfigPath.js";
import { npxCache, packageRunnerSegments } from "./PackageRunnerCachePath.js";

const MAX_PACKAGE_MANIFEST_BYTES = 1024 * 1024;

const reaPackageManifestSchema = z.object({
  name: z.literal(PRODUCT_IDENTITY.packageName),
  bin: z.object({ [PRODUCT_IDENTITY.cliBinary]: z.string() }),
});

export type InstalledReaPackageEvidence = "verified" | "absent" | "unknown";

const scriptPackageEvidence = (script: string): InstalledReaPackageEvidence => {
  const root = dirname(dirname(script));
  if (
    basename(root) !== PRODUCT_IDENTITY.packageName ||
    basename(dirname(root)) !== "node_modules"
  )
    return "absent";
  const manifestPath = join(root, "package.json");
  let value: unknown;
  try {
    const stat = statSync(manifestPath);
    if (!stat.isFile() || stat.size > MAX_PACKAGE_MANIFEST_BYTES)
      return "absent";
    value = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    return isEnoentError(cause) ? "absent" : "unknown";
  }
  const manifest = reaPackageManifestSchema.safeParse(value);
  return manifest.success &&
    resolve(root, manifest.data.bin[PRODUCT_IDENTITY.cliBinary]) === script
    ? "verified"
    : "absent";
};

const resolvedScript = (path: string): string | undefined => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

export const installedReaPackageEvidence = (
  path: string,
): InstalledReaPackageEvidence => {
  const selections = [
    ...new Set([resolvedScript(path), resolvedScript(resolve(path))]),
  ];
  const evidence = selections.map((script) =>
    script === undefined ? "unknown" : scriptPackageEvidence(script),
  );
  if (evidence.length === 1) return evidence[0] ?? "unknown";
  return evidence.every((value) => value === "absent") ? "absent" : "unknown";
};

const NPX_LAUNCHER_LAYOUTS: readonly (readonly string[])[] = [
  [".bin", PRODUCT_IDENTITY.cliBinary],
  [PRODUCT_IDENTITY.packageName, "scripts", "rea.mjs"],
];

const npxReaScript = (path: string, platform: NodeJS.Platform): boolean => {
  const segments = packageRunnerSegments(path, platform);
  return NPX_LAUNCHER_LAYOUTS.some((layout) => {
    const modules = segments.length - layout.length - 1;
    return (
      segments[modules] === "node_modules" &&
      layout.every(
        (segment, index) => segments[modules + 1 + index] === segment,
      ) &&
      npxCache(segments, modules)
    );
  });
};

const absent = (path: string): boolean => {
  try {
    lstatSync(path);
    return false;
  } catch (cause) {
    return isEnoentError(cause);
  }
};

const nixBin =
  /^(\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32}-(rea-nodejs|rea-agents)-(\d+\.\d+\.\d+))\/bin\/(node|rea|rea-agents)$/u;

const nixBinPath = (path: string) => {
  const match = nixBin.exec(path);
  if (!match || valid(match[3]) !== match[3]) return undefined;
  return { root: match[1]!, name: match[2], bin: match[4] };
};

const nixProfile =
  /^(?:\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32})-(?:profile|user-environment|system-path)$/u;

export const isNixProfileLauncher = (
  path: string | undefined,
  interpreter: string,
  platform: NodeJS.Platform,
): boolean => {
  if (
    platform !== "linux" ||
    !path ||
    !isAbsolute(path) ||
    path.startsWith("/nix/store/")
  )
    return false;
  const runtime = nixBinPath(interpreter);
  if (runtime?.name !== "rea-nodejs" || runtime.bin !== "node") return false;
  const bin = dirname(path);
  if (
    basename(bin) !== "bin" ||
    (basename(path) !== PRODUCT_IDENTITY.cliBinary &&
      basename(path) !== PRODUCT_IDENTITY.packageName)
  )
    return false;
  const profile = resolvedScript(dirname(bin));
  if (!profile || !nixProfile.test(profile)) return false;
  const script = resolvedScript(path);
  const suffix =
    "/lib/node_modules/" + PRODUCT_IDENTITY.packageName + "/scripts/rea.mjs";
  if (!script?.endsWith(suffix)) return false;
  const root = script.slice(0, -suffix.length);
  const launcher = nixBinPath(join(root, "bin", basename(path)));
  if (
    launcher?.name !== PRODUCT_IDENTITY.packageName ||
    !isExecutableFileSync(script) ||
    scriptPackageEvidence(script) !== "verified"
  )
    return false;
  try {
    return (
      statSync(script).size <= 64 * 1024 &&
      readFileSync(script, "utf8").startsWith("#!" + interpreter + "\n")
    );
  } catch {
    return false;
  }
};

export const removedReaInstallation = (
  interpreter: string,
  script: string,
  platform: NodeJS.Platform,
): "npx" | "nix" | undefined => {
  if (npxReaScript(script, platform) && absent(script)) return "npx";
  if (platform !== "linux") return undefined;
  const runtime = nixBinPath(interpreter);
  if (runtime?.name !== "rea-nodejs" || runtime.bin !== "node")
    return undefined;
  const launcher = nixBinPath(script);
  if (
    launcher?.name === PRODUCT_IDENTITY.packageName &&
    (launcher.bin === PRODUCT_IDENTITY.cliBinary ||
      launcher.bin === PRODUCT_IDENTITY.packageName) &&
    absent(launcher.root)
  )
    return "nix";
  return undefined;
};
