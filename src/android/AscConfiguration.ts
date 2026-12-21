import { constants as bufferConstants } from "node:buffer";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import type { ProviderRejectionCode } from "../domain/providerSelection.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { AnalysisControlLimit } from "../domain/analysisSettings.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import type { HostPlatform } from "../platform/HostPlatform.js";

/** Restart-only numeric bounds exported for the limit inventory verifier. */
export const DEFAULT_ASC_OPERATION_TIMEOUT_MS = 120_000;
export const MINIMUM_ASC_OPERATION_TIMEOUT_MS = 1;
export const MAXIMUM_ASC_OPERATION_TIMEOUT_MS = MAX_NODE_TIMER_DELAY_MS;
export const DEFAULT_ASC_MAX_APK_BYTES = 1024 * 1024 * 1024;
export const MINIMUM_ASC_MAX_APK_BYTES = 1;
export const MAXIMUM_ASC_MAX_APK_BYTES = Number.MAX_SAFE_INTEGER;
export const DEFAULT_ASC_MAX_DEX_BYTES = 512 * 1024 * 1024;
export const MINIMUM_ASC_MAX_DEX_BYTES = 1;
export const MAXIMUM_ASC_MAX_DEX_BYTES = Number.MAX_SAFE_INTEGER;
export const DEFAULT_ASC_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
export const MINIMUM_ASC_MAX_OUTPUT_BYTES = 1;
export const MAXIMUM_ASC_MAX_OUTPUT_BYTES = bufferConstants.MAX_STRING_LENGTH;

/** Project one ASC launch-environment budget into a typed refusal control. */
export const ascEnvironmentLimit = (
  environment: string,
  effectiveValue: number,
  unit: AnalysisControlLimit["unit"],
  defaultValue: number,
  minimum: number,
  maximum: number,
): Extract<AnalysisControlLimit, { readonly control_kind: "environment" }> => ({
  control_kind: "environment",
  environment,
  effective_value: effectiveValue,
  unit,
  minimum,
  maximum,
  default_value: defaultValue,
  applies_at: "next_startup",
});

/** Explicit caller-owned Python and independent input, expansion and wire budgets. */
export interface AscConfiguration {
  readonly python: string;
  readonly timeoutMs: number;
  readonly maxApkBytes: number;
  readonly maxDexBytes: number;
  readonly maxOutputBytes: number;
}

const unavailable = (
  operation: string,
  code: ProviderRejectionCode,
  reason: string,
  context: {
    readonly remediation: string;
    readonly diagnostics?: Readonly<Record<string, JsonValue>>;
  },
) =>
  new AnalysisCapabilityUnavailableError("asc", operation, reason, {
    diagnostics: { ...context.diagnostics, asc_availability_code: code },
    remediationAction: context.remediation,
  });

/** Validate every optional bound before opening a target or starting Python. */
export const resolveAscConfiguration = async (
  environment: Readonly<Record<string, string | undefined>>,
  operation: string,
  host: HostPlatform,
): Promise<AscConfiguration> => {
  if (host.platform !== "linux" && host.platform !== "darwin")
    throw unavailable(
      operation,
      "unsupported_host",
      "DroidASC is enabled only on Linux and macOS through the shared owned-process API; Windows worker supervision is not enabled.",
      {
        remediation:
          "Select Linux or macOS for the optional ASC backend, or keep the existing JADX workflow on a supported host.",
        diagnostics: { platform: host.platform },
      },
    );
  const python = environment.REA_ASC_PYTHON;
  if (python === undefined)
    throw unavailable(
      operation,
      "not_configured",
      "REA_ASC_PYTHON is not configured.",
      {
        remediation:
          "Set REA_ASC_PYTHON to an existing absolute Python executable with a caller-supplied compatible DroidASC installation or PYTHONPATH; REA installs nothing.",
      },
    );
  if (python.length === 0 || !isAbsolute(python) || python.includes("\0"))
    throw unavailable(
      operation,
      "open_options_invalid",
      "REA_ASC_PYTHON must select one explicit absolute Python executable.",
      {
        remediation:
          "Set REA_ASC_PYTHON to one existing absolute Python executable path without NUL characters.",
        diagnostics: { setting: "REA_ASC_PYTHON", selected_python: python },
      },
    );
  const number = (
    name: string,
    fallback: number,
    minimum: number,
    maximum: number,
  ): number => {
    const text = environment[name];
    if (text === undefined) return fallback;
    const value = Number(text);
    if (
      !/^[0-9]+$/u.test(text) ||
      !Number.isSafeInteger(value) ||
      value < minimum ||
      value > maximum
    )
      throw unavailable(
        operation,
        "open_options_invalid",
        `${name} must be a decimal integer from ${String(minimum)} to ${String(maximum)}.`,
        {
          remediation: `Set ${name} to a decimal integer from ${String(minimum)} to ${String(maximum)}, or unset it to use the default.`,
          diagnostics: {
            setting: name,
            selected_value: text,
            minimum,
            maximum,
          },
        },
      );
    return value;
  };
  const configuration: AscConfiguration = {
    python,
    timeoutMs: number(
      "REA_ASC_OPERATION_TIMEOUT_MS",
      DEFAULT_ASC_OPERATION_TIMEOUT_MS,
      MINIMUM_ASC_OPERATION_TIMEOUT_MS,
      MAXIMUM_ASC_OPERATION_TIMEOUT_MS,
    ),
    maxApkBytes: number(
      "REA_ASC_MAX_APK_BYTES",
      DEFAULT_ASC_MAX_APK_BYTES,
      MINIMUM_ASC_MAX_APK_BYTES,
      MAXIMUM_ASC_MAX_APK_BYTES,
    ),
    maxDexBytes: number(
      "REA_ASC_MAX_DEX_BYTES",
      DEFAULT_ASC_MAX_DEX_BYTES,
      MINIMUM_ASC_MAX_DEX_BYTES,
      MAXIMUM_ASC_MAX_DEX_BYTES,
    ),
    maxOutputBytes: number(
      "REA_ASC_MAX_OUTPUT_BYTES",
      DEFAULT_ASC_MAX_OUTPUT_BYTES,
      MINIMUM_ASC_MAX_OUTPUT_BYTES,
      MAXIMUM_ASC_MAX_OUTPUT_BYTES,
    ),
  };
  let executableFailure:
    | { readonly cause?: unknown; readonly reason: string }
    | undefined;
  try {
    await access(python, constants.X_OK);
    if (!(await stat(python)).isFile())
      executableFailure = { reason: "not a regular executable file" };
  } catch (cause: unknown) {
    executableFailure = { cause, reason: "not accessible or executable" };
  }
  if (executableFailure !== undefined) {
    throw new AnalysisCapabilityUnavailableError(
      "asc",
      operation,
      `Selected REA_ASC_PYTHON is not executable: ${python}`,
      {
        ...(executableFailure.cause === undefined
          ? {}
          : { cause: executableFailure.cause }),
        diagnostics: {
          asc_availability_code: "executable_missing",
          python_executable: python,
          reason: executableFailure.reason,
        },
        remediationAction:
          "Select an existing executable Python interpreter with REA_ASC_PYTHON; REA does not install Python or DroidASC.",
      },
    );
  }
  return configuration;
};
