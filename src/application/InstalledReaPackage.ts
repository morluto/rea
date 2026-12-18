import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";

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

export const removedNpxReaScript = (
  path: string,
  platform: NodeJS.Platform,
): boolean => {
  const segments = packageRunnerSegments(path, platform);
  const matches = NPX_LAUNCHER_LAYOUTS.some((layout) => {
    const modules = segments.length - layout.length - 1;
    return (
      segments[modules] === "node_modules" &&
      layout.every(
        (segment, index) => segments[modules + 1 + index] === segment,
      ) &&
      npxCache(segments, modules)
    );
  });
  if (!matches) return false;
  try {
    lstatSync(path);
    return false;
  } catch (cause) {
    return isEnoentError(cause);
  }
};
