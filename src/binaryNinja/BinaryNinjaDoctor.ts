import type { DoctorProviderInspection } from "../ports/DoctorProviderInspection.js";
import {
  BINARY_NINJA_NOT_CONFIGURED_REMEDIATION,
  readBinaryNinjaConfiguration,
  type BinaryNinjaConfiguration,
} from "./BinaryNinjaConfiguration.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import type { Result } from "../domain/result.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";

export const BINARY_NINJA_DOCTOR_SETTINGS = [
  "REA_BINARY_NINJA_MCP_CONFIG",
] as const;

export const inspectBinaryNinjaRegistration = async (
  path: string | undefined,
  resourceScope: RetainedResourceScope,
  signal?: AbortSignal,
  registration?: Promise<Result<BinaryNinjaConfiguration, ConfigurationError>>,
): Promise<DoctorProviderInspection> => {
  const parsed =
    path === undefined
      ? undefined
      : await (registration ??
          readBinaryNinjaConfiguration(path, {
            resourceScope,
            ...(signal === undefined ? {} : { signal }),
          }));
  const valid = parsed?.ok === true;
  return {
    id: "binary-ninja",
    configured: path !== undefined,
    available: valid,
    providerVersion: null,
    registrationEnvironment:
      valid && path !== undefined ? { REA_BINARY_NINJA_MCP_CONFIG: path } : {},
    checks: [
      valid
        ? {
            name: "registration",
            ok: true,
            code: null,
            detail:
              "Binary Ninja MCP registration is valid. Server availability, the open file, and its identity are checked when analysis starts; no connection was made.",
            remediation: null,
            classification: "healthy",
          }
        : {
            name: "registration",
            ok: false,
            code:
              path === undefined ? "not_configured" : "invalid_configuration",
            detail:
              parsed !== undefined && !parsed.ok
                ? parsed.error.message
                : "Binary Ninja MCP registration is not configured.",
            remediation:
              path === undefined
                ? BINARY_NINJA_NOT_CONFIGURED_REMEDIATION
                : "Set REA_BINARY_NINJA_MCP_CONFIG to your Binary Ninja GUI MCP registration JSON; see docs/providers/binary-ninja.md.",
            classification:
              path === undefined ? "missing_analysis_engine" : "config_drift",
          },
    ],
  };
};
