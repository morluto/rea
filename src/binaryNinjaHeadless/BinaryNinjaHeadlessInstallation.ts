import { accessSync, constants, statSync } from "node:fs";

import {
  appendCallerPath,
  isQualifiedCallerPath,
} from "../filesystem/callerPath.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";

import type { ProviderRejectionCode } from "../domain/providerSelection.js";
import type { JsonValue } from "../domain/jsonValue.js";

export interface BinaryNinjaHeadlessSettings {
  readonly binaryNinjaInstallDir?: string | undefined;
  readonly binaryNinjaPythonPath?: string | undefined;
}

type Component = "directory" | "api" | "python";
type Probe = "present" | "missing" | { readonly systemCode: string | null };

export interface BinaryNinjaHeadlessInstallationHost {
  readonly platform: NodeJS.Platform;
  readonly programFiles?: string | undefined;
  probe(path: string, component: Component): Probe;
}

export interface AvailableBinaryNinjaHeadlessInstallation {
  readonly status: "available";
  readonly installDir: string;
  readonly installDirSource: "setting" | "default";

  readonly apiDir: string;
  readonly pythonPath: string;
  readonly pythonSource: "setting" | "bundled";
}

export interface UnavailableBinaryNinjaHeadlessInstallation {
  readonly status: "unavailable";
  readonly code: ProviderRejectionCode;
  readonly reason: string;
  readonly installDir: string | null;
  readonly installDirSource: "setting" | "default" | null;
  readonly apiDir: string | null;
  readonly pythonPath: string | null;
  readonly pythonSource: "setting" | "bundled" | null;
  readonly component: Component;
  readonly systemCode: string | null;
}

export type BinaryNinjaHeadlessInstallation =
  | AvailableBinaryNinjaHeadlessInstallation
  | UnavailableBinaryNinjaHeadlessInstallation;

const INSTALL_DIR_SETTING = "BINARY_NINJA_INSTALL_DIR";
const PYTHON_SETTING = "REA_BINARY_NINJA_PYTHON";

const defaultInstallDir = (
  host: BinaryNinjaHeadlessInstallationHost,
): string | undefined => {
  switch (host.platform) {
    case "win32":
      return appendCallerPath(
        host.programFiles ?? "C:\\Program Files",
        "Vector35/BinaryNinja",
        host.platform,
      );
    case "darwin":
      return "/Applications/Binary Ninja.app/Contents/Resources";
    default:
      return undefined;
  }
};

const probeFilesystem = (
  path: string,
  component: Component,
  platform: NodeJS.Platform,
): Probe => {
  try {
    const stats = statSync(path);
    if (component === "directory")
      return stats.isDirectory() ? "present" : "missing";
    if (!stats.isFile()) return "missing";
    if (component === "api") accessSync(path, constants.R_OK);
    else if (platform !== "win32") accessSync(path, constants.X_OK);
    return "present";
  } catch (cause) {
    const systemCode = systemCodeFromError(cause);
    return systemCode === "ENOENT" || systemCode === "ENOTDIR"
      ? "missing"
      : { systemCode: systemCode ?? null };
  }
};

export const systemBinaryNinjaHeadlessInstallationHost = (
  platform: NodeJS.Platform,
  environment: Readonly<NodeJS.ProcessEnv>,
): BinaryNinjaHeadlessInstallationHost => ({
  platform,
  programFiles: environment.PROGRAMFILES ?? environment.ProgramFiles,
  probe: (path, component) => probeFilesystem(path, component, platform),
});

export const inspectBinaryNinjaHeadlessInstallation = (
  settings: BinaryNinjaHeadlessSettings,
  host: BinaryNinjaHeadlessInstallationHost,
): BinaryNinjaHeadlessInstallation => {
  const selected = settings.binaryNinjaInstallDir;
  const installDir = selected ?? defaultInstallDir(host);
  const installDirSource = selected === undefined ? "default" : "setting";
  const apiDir =
    installDir === undefined
      ? undefined
      : appendCallerPath(installDir, "python", host.platform);
  const pythonPath =
    settings.binaryNinjaPythonPath ??
    (host.platform === "win32" && installDir !== undefined
      ? appendCallerPath(installDir, "plugins/python/python.exe", host.platform)
      : undefined);
  const pythonSource =
    settings.binaryNinjaPythonPath === undefined ? "bundled" : "setting";

  const unavailable = (
    component: Component,
    code: ProviderRejectionCode,
    reason: string,
    systemCode: string | null = null,
  ): UnavailableBinaryNinjaHeadlessInstallation => ({
    status: "unavailable",
    code,
    reason,
    component,
    systemCode,
    installDir: installDir ?? null,
    installDirSource: installDir === undefined ? null : installDirSource,
    apiDir: apiDir ?? null,
    pythonPath: pythonPath ?? null,
    pythonSource: pythonPath === undefined ? null : pythonSource,
  });

  if (installDir === undefined || apiDir === undefined)
    return unavailable(
      "directory",
      "not_configured",
      `Set ${INSTALL_DIR_SETTING} to the Binary Ninja installation directory that contains its python/binaryninja package. This host has no vendor default location.`,
    );
  const check = (
    path: string,
    component: Component,
    code: ProviderRejectionCode,
    missing: string,
  ) => {
    if (!isQualifiedCallerPath(path, host.platform))
      return unavailable(
        component,
        "runtime_unavailable",
        `Binary Ninja requires a fully qualified path for ${component}: ${path}`,
      );
    const result = host.probe(path, component);
    if (result === "present") return undefined;
    if (result === "missing") return unavailable(component, code, missing);
    return unavailable(
      component,
      "runtime_unavailable",
      `Cannot access the Binary Ninja ${component} at ${path} (${result.systemCode ?? "unknown system error"}).`,
      result.systemCode,
    );
  };
  const failure =
    check(
      installDir,
      "directory",
      selected === undefined ? "not_configured" : "runtime_missing",
      selected === undefined
        ? `No Binary Ninja installation was found at ${installDir}. Set ${INSTALL_DIR_SETTING} to the installation directory.`
        : `${INSTALL_DIR_SETTING} does not name an existing directory: ${installDir}`,
    ) ??
    check(
      appendCallerPath(apiDir, "binaryninja/__init__.py", host.platform),
      "api",
      "runtime_missing",
      `${INSTALL_DIR_SETTING} must name an installation containing python/binaryninja. The Python API package is missing under ${apiDir}.`,
    );
  if (failure !== undefined) return failure;
  if (pythonPath === undefined)
    return unavailable(
      "python",
      "executable_missing",
      `Set ${PYTHON_SETTING} to a Python 3 interpreter able to load the Binary Ninja API from ${apiDir}. REA does not search PATH.`,
    );
  return (
    check(
      pythonPath,
      "python",
      "executable_missing",
      `No Python interpreter file was found at ${pythonPath}. Set ${PYTHON_SETTING} to a compatible Python 3 interpreter.`,
    ) ?? {
      status: "available",
      installDir,
      installDirSource,
      apiDir,
      pythonPath,
      pythonSource,
    }
  );
};

export const binaryNinjaHeadlessInstallationDiagnostics = (
  inspection: BinaryNinjaHeadlessInstallation,
  platform: NodeJS.Platform,
): Readonly<Record<string, JsonValue>> => ({
  platform,
  install_dir: inspection.installDir,
  install_dir_source: inspection.installDirSource,
  api_dir: inspection.apiDir,
  python_path: inspection.pythonPath,
  python_source: inspection.pythonSource,
  ...(inspection.status === "unavailable"
    ? { component: inspection.component, system_code: inspection.systemCode }
    : {}),
  engine_probed: false,
  license_verified: false,
});
