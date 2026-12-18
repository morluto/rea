import type { DoctorProviderInspection } from "../ports/DoctorProviderInspection.js";
import {
  binaryNinjaHeadlessInstallationDiagnostics,
  inspectBinaryNinjaHeadlessInstallation,
  systemBinaryNinjaHeadlessInstallationHost,
} from "./BinaryNinjaHeadlessInstallation.js";
import { BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY } from "./BinaryNinjaHeadlessProviderCapabilities.js";

const CONFIGURATION_SETTINGS = [
  "BINARY_NINJA_INSTALL_DIR",
  "REA_BINARY_NINJA_PYTHON",
] as const;

export const BINARY_NINJA_DOCTOR_SETTINGS = [
  ...CONFIGURATION_SETTINGS,
  "PROGRAMFILES",
] as const;

export const binaryNinjaHeadlessConfigured = (
  environment: Readonly<NodeJS.ProcessEnv>,
  unresolved: readonly string[] = [],
): boolean | null => {
  if (
    environment.REA_ANALYSIS_PROVIDER ===
      BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY.id ||
    CONFIGURATION_SETTINGS.some((name) => environment[name] !== undefined)
  )
    return true;
  return CONFIGURATION_SETTINGS.some((name) => unresolved.includes(name))
    ? null
    : false;
};

export const inspectBinaryNinjaHeadlessProvider = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): DoctorProviderInspection => {
  const installation = inspectBinaryNinjaHeadlessInstallation(
    {
      binaryNinjaInstallDir: environment.BINARY_NINJA_INSTALL_DIR,
      binaryNinjaPythonPath: environment.REA_BINARY_NINJA_PYTHON,
    },
    systemBinaryNinjaHeadlessInstallationHost(platform, environment),
  );
  const details = {
    ...binaryNinjaHeadlessInstallationDiagnostics(installation, platform),
    license_verified: false,
  };
  const common = {
    id: BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY.id,
    configured: binaryNinjaHeadlessConfigured(environment),
    providerVersion: null,
    registrationEnvironment: {},
  };
  if (installation.status === "available")
    return {
      ...common,
      available: null,
      verifiedScope: "installation",
      checks: [
        {
          name: "installation",
          ok: true,
          classification: "healthy",
          code: null,
          detail:
            "Found the Binary Ninja Python API and interpreter. REA did not start Binary Ninja or check its license.",
          details,
          remediation: null,
        },
      ],
    };
  const python = installation.component === "python";
  const action = python
    ? "Ask your agent to set REA_BINARY_NINJA_PYTHON to a Python 3 interpreter you can run."
    : "Ask your agent to set BINARY_NINJA_INSTALL_DIR to your licensed Binary Ninja installation. Free and Personal editions cannot run headless analysis.";
  return {
    ...common,
    available: false,
    checks: [
      {
        name: "installation",
        ok: false,
        classification:
          installation.code === "runtime_unavailable"
            ? "runtime_failure"
            : "missing_dependency",
        code: installation.code,
        detail: python
          ? "REA could not use the selected Python interpreter."
          : "REA could not find a usable Binary Ninja Python API.",
        details: { ...details, reason: installation.reason },
        remediation: `${action} Then run rea doctor --provider binary-ninja-headless.`,
      },
    ],
  };
};
