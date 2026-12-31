import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { valid, validRange } from "semver";
import { z } from "zod";

import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { isEnoentError } from "./ClientConfigPath.js";
import {
  bunxCachePackageReference,
  npxCache,
  packageRunnerSegments,
} from "./PackageRunnerCachePath.js";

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

const buildManifestSchema = z.object({
  dependencies: z.record(z.string(), z.string()).default({}),
  files: z.array(z.string()).default([]),
});

const installationComplete = (
  script: string,
  running: string,
  contents: Buffer,
): boolean => {
  const manifest = buildManifestSchema.safeParse(
    JSON.parse(contents.toString("utf8")),
  );
  if (!manifest.success) return false;
  const root = dirname(dirname(script));
  const lookup = createRequire(script).resolve;
  const [present, expected] = [script, running].map((entry) =>
    readdirSync(join(dirname(dirname(entry)), "dist"), {
      encoding: "utf8",
      recursive: true,
    }),
  );
  const installed = new Set(present);
  return (
    Object.keys(manifest.data.dependencies).every((name) =>
      lookup
        .paths(name)
        ?.some((modules) => existsSync(join(modules, name, "package.json"))),
    ) &&
    manifest.data.files
      .filter((file) => file.startsWith("scripts/"))
      .every((file) => existsSync(join(root, file))) &&
    expected?.every((file) => installed.has(file)) === true
  );
};

const readBuildFile = (path: string): Buffer | undefined => {
  const stat = statSync(path);
  return stat.isFile() && stat.size <= MAX_PACKAGE_MANIFEST_BYTES
    ? readFileSync(path)
    : undefined;
};

export const startsSameReaBuild = (
  candidate: string,
  current: string,
): boolean => {
  const script = resolvedScript(candidate);
  const running = resolvedScript(current);
  if (script === undefined || running === undefined) return false;
  const buildFiles = (entry: string) => {
    const root = dirname(dirname(entry));
    return [
      join(root, "package.json"),
      entry,
      join(root, "dist", "mcp", "main.js"),
    ].map(readBuildFile);
  };
  try {
    const installed = buildFiles(script);
    const selected = buildFiles(running);
    const [manifest] = installed;
    return (
      manifest !== undefined &&
      installed.every(
        (contents, index) =>
          contents !== undefined && selected[index]?.equals(contents) === true,
      ) &&
      installationComplete(script, running, manifest)
    );
  } catch {
    return false;
  }
};

const REA_PACKAGE_SCRIPT = [
  PRODUCT_IDENTITY.packageName,
  "scripts",
  "rea.mjs",
] as const;
const REA_BIN_ALIAS = [".bin", PRODUCT_IDENTITY.cliBinary] as const;

const NPX_LAUNCHER_LAYOUTS = [
  REA_BIN_ALIAS,
  [".bin", PRODUCT_IDENTITY.packageName],
  REA_PACKAGE_SCRIPT,
] as const;

const BUNX_POSIX_LAUNCHER_LAYOUTS = [
  REA_PACKAGE_SCRIPT,
  REA_BIN_ALIAS,
] as const;

const launcherModules = (
  segments: readonly string[],
  layouts: readonly (readonly string[])[],
): number | undefined => {
  for (const layout of layouts) {
    const modules = segments.length - layout.length - 1;
    if (
      segments[modules] === "node_modules" &&
      layout.every(
        (segment, index) => segments[modules + 1 + index] === segment,
      )
    )
      return modules;
  }
  return undefined;
};

const npxReaScript = (path: string, platform: NodeJS.Platform): boolean => {
  const segments = packageRunnerSegments(path, platform);
  const modules = launcherModules(segments, NPX_LAUNCHER_LAYOUTS);
  return modules !== undefined && npxCache(segments, modules);
};

const BUNX_PACKAGE_TAG = /^[a-z][a-z0-9._-]*$/iu;

const bunxReaScript = (path: string, platform: NodeJS.Platform): boolean => {
  const segments = packageRunnerSegments(path, platform);
  const modules = launcherModules(
    segments,
    platform === "win32" ? [REA_PACKAGE_SCRIPT] : BUNX_POSIX_LAUNCHER_LAYOUTS,
  );
  if (modules === undefined) return false;
  const reference = bunxCachePackageReference(segments, modules);
  const prefix = `${PRODUCT_IDENTITY.packageName}@`;
  if (!reference?.startsWith(prefix)) return false;
  const selector = reference.slice(prefix.length);
  return (
    selector.length > 0 &&
    (BUNX_PACKAGE_TAG.test(selector) || validRange(selector) !== null)
  );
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
  /^(\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32}-(rea-nodejs|rea-agents)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?))\/bin\/(node|rea|rea-agents)$/u;

const nixBinPath = (path: string) => {
  const match = nixBin.exec(path);
  if (!match || valid(match[3]) !== match[3]) return undefined;
  return { root: match[1]!, name: match[2], bin: match[4] };
};

const nixProfile =
  /^(?:\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32})-(?:home-manager-path|profile|user-environment|system-path)$/u;

const verifiedNixScript = (path: string, interpreter: string) => {
  const script = resolvedScript(path);
  const suffix =
    "/lib/node_modules/" + PRODUCT_IDENTITY.packageName + "/scripts/rea.mjs";
  if (!script?.endsWith(suffix)) return undefined;
  const root = script.slice(0, -suffix.length);
  const launcher = nixBinPath(join(root, "bin", PRODUCT_IDENTITY.cliBinary));
  if (
    launcher?.name !== PRODUCT_IDENTITY.packageName ||
    !isExecutableFileSync(script) ||
    scriptPackageEvidence(script) !== "verified"
  )
    return undefined;
  try {
    if (
      statSync(script).size > 64 * 1024 ||
      !readFileSync(script, "utf8").startsWith("#!" + interpreter + "\n")
    )
      return undefined;
    return { script, root };
  } catch {
    return undefined;
  }
};

const nixLauncher = (
  path: string,
  script: string,
  root: string,
): { kind: "profile" | "result"; path: string } | undefined => {
  const bin = dirname(path);
  if (
    basename(bin) !== "bin" ||
    (basename(path) !== PRODUCT_IDENTITY.cliBinary &&
      basename(path) !== PRODUCT_IDENTITY.packageName)
  )
    return undefined;
  const directory = dirname(bin);
  const target = resolvedScript(directory);
  if (!target) return undefined;
  const profile = nixProfile.test(target);
  if (!profile && !/^result(?:-[0-9]+)?$/u.test(basename(directory)))
    return undefined;
  if (profile) return { kind: "profile", path };
  const installed = join(root, "bin", basename(path));
  if (target === root && resolvedScript(installed) === script)
    return { kind: "result", path: installed };
  return undefined;
};

const linkTarget = (path: string): string | undefined => {
  try {
    const name = basename(path);
    if (!name || name === "." || name === "..") return undefined;
    const physicalParent = realpathSync(dirname(path));
    const link = resolve(physicalParent, name);
    if (
      !link.startsWith(
        physicalParent.endsWith(sep) ? physicalParent : physicalParent + sep,
      )
    )
      return undefined;
    const target = readlinkSync(link);
    return resolve(physicalParent, target);
  } catch {
    return undefined;
  }
};

export const nixRegistrationLauncher = (
  path: string | undefined,
  interpreter: string,
  platform: NodeJS.Platform,
): { kind: "profile" | "result"; path: string } | undefined => {
  if (
    platform !== "linux" ||
    !path ||
    !isAbsolute(path) ||
    path.startsWith("/nix/store/")
  )
    return undefined;
  const runtime = nixBinPath(interpreter);
  if (runtime?.name !== "rea-nodejs" || runtime.bin !== "node")
    return undefined;
  const selected = verifiedNixScript(path, interpreter);
  if (!selected) return undefined;
  let current = path;
  const seen = new Set<string>();
  for (let hops = 0; hops < 8; hops++) {
    if (seen.has(current) || current.startsWith("/nix/store/"))
      return undefined;
    const launcher = nixLauncher(current, selected.script, selected.root);
    if (launcher !== undefined) return launcher;
    seen.add(current);
    const bin = linkTarget(dirname(current));
    if (bin !== undefined) {
      const throughBin = join(bin, basename(current));
      if (selected.script === resolvedScript(throughBin)) {
        current = throughBin;
        continue;
      }
    }
    const target = linkTarget(current);
    if (target === undefined || resolvedScript(target) !== selected.script)
      return undefined;
    current = target;
  }
  return undefined;
};

export type RemovedReaInstallation = "npx" | "bunx" | "nix";

export const removedReaInstallation = (
  interpreter: string,
  script: string,
  platform: NodeJS.Platform,
): RemovedReaInstallation | undefined => {
  if (npxReaScript(script, platform) && absent(script)) return "npx";
  if (bunxReaScript(script, platform) && absent(script)) return "bunx";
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
