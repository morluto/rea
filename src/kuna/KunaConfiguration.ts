import {
  DEFAULT_KUNA_FUNCTION_TIMEOUT_MS,
  DEFAULT_KUNA_PROJECT_TIMEOUT_MS,
  MAX_NODE_TIMER_DELAY_MS,
} from "../domain/analysisResourceLimits.js";
import { isAbsolute } from "node:path";

import { errorMessage } from "../kernel/errorMessage.js";
import {
  absoluteCallerPath,
  isQualifiedCallerPath,
} from "../filesystem/callerPath.js";

import { ConfigurationError } from "../domain/configurationErrors.js";
import { currentAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import {
  defaultKunaCacheDirectory,
  reaCacheLocationSettings,
} from "../filesystem/cacheDirectory.js";
import { providerStartupTimeoutSchema } from "../config/providerStartupTimeout.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  KUNA_COMMAND_REMEDIATION,
  KUNA_NOT_CONFIGURED_REMEDIATION,
  KUNA_UNSUPPORTED_HOST_REMEDIATION,
} from "./KunaRelease.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { AnalysisTimeoutError } from "../domain/analysisErrorCore.js";
import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";

/**
 * Variables a source-built Kuna uses to find compiled SLEIGH specifications.
 * A release executable carries those specifications and ignores both.
 */
export const KUNA_SPEC_VARIABLES = ["KUNA_SPECS", "SLEIGHHOME"] as const;

export type KunaSpecVariable = (typeof KUNA_SPEC_VARIABLES)[number];

/**
 * Caller-selected specification root. `path` is absolute: a relative selection
 * is resolved from REA's working directory before it is stored.
 */
export interface KunaSelectedSpec {
  readonly variable: KunaSpecVariable;
  readonly path: string;
}

/** Kuna caps its own decode lanes and worker pool at 32. */
export const MAXIMUM_KUNA_JOBS = 32;

/**
 * A serial (`--jobs 1`) export is Kuna's reference answer: it decompiles
 * callees before callers, which recovers prototypes that parallel workers
 * cannot. Measured on coreutils sort, 40-60% of functions differ otherwise.
 * The serial export is the default and the minimum supported job count.
 */
export const SERIAL_KUNA_JOBS = 1;

/** Measured sqlite3 exports occupy ~25 MiB; four GiB retains many projects. */
export const DEFAULT_KUNA_CACHE_MAX_BYTES = 4 * 1024 ** 3;

/** One project needs its .c, .h, .asm, inventory and manifest; refuse smaller caps. */
export const MINIMUM_KUNA_CACHE_MAX_BYTES = 1024 ** 2;

/** Cache accounting must remain exactly representable. */
export const MAXIMUM_KUNA_CACHE_MAX_BYTES = Number.MAX_SAFE_INTEGER;

/** Caller-selected Kuna installation and REA-owned project cache policy. */
export interface KunaConfiguration {
  /** Caller-selected executable path, preserved exactly as configured. */
  readonly command: string;
  /** REA-owned cache root; Kuna's own spec cache lives beneath it too. */
  readonly cacheRoot: string;
  readonly cacheMaxBytes: number;
  readonly projectTimeoutMs: number;
  readonly projectTimeoutSource: "default" | "setting" | "runtime";
  /** Deadline for one single-function `kuna decompile` run. */
  readonly functionTimeoutMs: number;
  readonly functionTimeoutSource: "default" | "setting" | "runtime";
  /** False when the launch seed was invalid and only a runtime override admitted the open. */
  readonly projectTimeoutLaunchValid?: boolean;
  readonly functionTimeoutLaunchValid?: boolean;
  readonly jobs: number;
  /** Host whose path rules interpreted these settings, including spec roots. */
  readonly platform: NodeJS.Platform;
  /**
   * `KUNA_SPECS` and `SLEIGHHOME` from the environment passed to
   * {@link readKunaConfiguration}. Empty when that environment did not set
   * them. Relative selections are absolute paths resolved from REA's working
   * directory; they are not read from `process.env` again later.
   */
  readonly externalSpecs: readonly KunaSelectedSpec[];
}

/** One configured deadline and the setting that owns it. */
export interface KunaDeadline {
  readonly setting: "REA_KUNA_TIMEOUT_MS" | "REA_KUNA_PROJECT_TIMEOUT_MS";
  readonly ms: number;
  readonly source: "default" | "setting" | "runtime";
}

/** Single-function decompiles and the standalone inventory. */
const kunaDeadline = (
  configuration: KunaConfiguration,
  setting: KunaDeadline["setting"],
  overrideSetting: "kuna.function_timeout_ms" | "kuna.project_timeout_ms",
  ms: number,
  source: KunaDeadline["source"],
  launchValid: boolean | undefined,
): KunaDeadline => {
  const override =
    currentAnalysisOperationSnapshot()?.overrides[overrideSetting];
  if (override !== undefined)
    return { setting, ms: override, source: "runtime" };
  if (launchValid === false) {
    const constraint = `${setting} is not a valid launch seed and no runtime override is active.`;
    throw new ConfigurationError(constraint, {
      settings: [{ setting, constraint, update_mode: "runtime" }],
      remediationAction: `Use update_analysis_settings to set ${overrideSetting} to a valid millisecond timeout, then retry the operation. The launch seed is ${setting}.`,
    });
  }
  return { setting, ms, source };
};

/** `subject` did not finish within `deadline`; name its runtime setting. */
export const kunaDeadlineTimeout = (
  operation: string,
  deadline: KunaDeadline,
  subject: string,
  details?: Pick<AnalysisErrorOptions, "cause" | "capturedOutput" | "cleanup">,
): AnalysisTimeoutError => {
  const { setting, ms, source } = deadline;
  const analysisSetting =
    setting === "REA_KUNA_TIMEOUT_MS"
      ? "kuna.function_timeout_ms"
      : "kuna.project_timeout_ms";
  return new AnalysisTimeoutError(operation, ms, {
    ...details,
    limit: analysisSettingLimit(analysisSetting, ms, source),
    userMessage: `${subject} did not finish within ${analysisSetting} (${String(ms)} ms).`,
    remediationAction: `${analysisSetting} is ${String(ms)} ms. It can be changed at runtime with update_analysis_settings. The launch seed is ${setting}.`,
  });
};

export const kunaFunctionDeadline = (
  configuration: KunaConfiguration,
): KunaDeadline =>
  kunaDeadline(
    configuration,
    "REA_KUNA_TIMEOUT_MS",
    "kuna.function_timeout_ms",
    configuration.functionTimeoutMs,
    configuration.functionTimeoutSource,
    configuration.functionTimeoutLaunchValid,
  );

/** The project export and whole-program string, graph and xref scans. */
export const kunaProjectDeadline = (
  configuration: KunaConfiguration,
): KunaDeadline =>
  kunaDeadline(
    configuration,
    "REA_KUNA_PROJECT_TIMEOUT_MS",
    "kuna.project_timeout_ms",
    configuration.projectTimeoutMs,
    configuration.projectTimeoutSource,
    configuration.projectTimeoutLaunchValid,
  );

/** A literal Kuna cache setting bypasses all default-location inputs. */
export const kunaCacheLocationSettings = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): readonly string[] =>
  environment.REA_KUNA_CACHE_DIR === undefined
    ? reaCacheLocationSettings(environment, platform)
    : [];

/** Why the configured environment cannot select a Kuna installation. */
export interface KunaConfigurationFailure {
  readonly code: "not_configured" | "open_options_invalid" | "unsupported_host";
  readonly reason: string;
  readonly setting: string | null;
  readonly remediation: string;
}

const failure = (
  code: KunaConfigurationFailure["code"],
  reason: string,
  setting: string | null = null,
): Result<never, KunaConfigurationFailure> =>
  err({
    code,
    reason,
    setting,
    remediation:
      code === "unsupported_host"
        ? KUNA_UNSUPPORTED_HOST_REMEDIATION
        : code === "not_configured"
          ? KUNA_NOT_CONFIGURED_REMEDIATION
          : setting === null || setting === "REA_KUNA_COMMAND"
            ? KUNA_COMMAND_REMEDIATION
            : `Correct ${setting} to meet the reported constraint, or unset it to use its default. Restart REA after changing the environment.`,
  });

/**
 * Relative specification roots are resolved from REA's working directory once,
 * here, so the identity scan and the child both see that absolute path. A
 * path that cannot be resolved honestly is a configuration error.
 */
const qualifiedExternalSpecs = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Result<readonly KunaSelectedSpec[], KunaConfigurationFailure> => {
  const qualified: KunaSelectedSpec[] = [];
  for (const variable of KUNA_SPEC_VARIABLES) {
    const selected = environment[variable];
    if (selected === undefined || selected === "") continue;
    const spec = { variable, path: selected };
    if (isQualifiedCallerPath(spec.path, platform)) {
      qualified.push(spec);
      continue;
    }
    let path: string;
    try {
      path = absoluteCallerPath(spec.path, { platform });
    } catch (cause: unknown) {
      return failure(
        "open_options_invalid",
        `${spec.variable} could not be resolved from the working directory: ${errorMessage(cause)}. Received ${spec.path}.`,
        spec.variable,
      );
    }
    if (!isQualifiedCallerPath(path, platform))
      return failure(
        "open_options_invalid",
        `${spec.variable} must resolve to an absolute path; received ${spec.path}.`,
        spec.variable,
      );
    qualified.push({ variable, path });
  }
  return ok(qualified);
};

const positiveInteger = (value: string): number | undefined =>
  /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : undefined;

/**
 * A runtime override replaces an invalid launch string. Cache size and jobs
 * stay launch-only and still fail closed.
 */
const configuredTimeout = (
  raw: string | undefined,
  setting: string,
  fallback: number,
): Result<
  {
    readonly ms: number;
    readonly source: "default" | "setting";
    readonly launchValid: boolean;
  },
  KunaConfigurationFailure
> => {
  if (raw === undefined)
    return ok({ ms: fallback, source: "default", launchValid: true });
  const parsed = providerStartupTimeoutSchema.safeParse(raw);
  if (parsed.success)
    return ok({ ms: parsed.data, source: "setting", launchValid: true });
  return ok({ ms: fallback, source: "default", launchValid: false });
};

const refuseInvalidLaunch = (
  raw: string | undefined,
  setting: string,
  parsed: { readonly launchValid: boolean },
): Result<void, KunaConfigurationFailure> => {
  if (parsed.launchValid) return ok(undefined);
  return failure(
    "open_options_invalid",
    `${setting} must be a decimal millisecond count from 1 to ${String(MAX_NODE_TIMER_DELAY_MS)}; received ${String(raw)}.`,
    setting,
  );
};

/** Parse the Kuna settings without touching the filesystem or the executable. */
export const readKunaConfiguration = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Result<KunaConfiguration, KunaConfigurationFailure> => {
  // Host support comes first: no setting makes this host usable, so an
  // unset command must not read as a repair the person could make.
  if (platform !== "darwin" && platform !== "linux")
    return failure("unsupported_host", KUNA_UNSUPPORTED_HOST_REMEDIATION);
  const command = environment.REA_KUNA_COMMAND;
  if (command === undefined || command.length === 0)
    return failure("not_configured", "REA_KUNA_COMMAND is not set.");
  if (!isAbsolute(command))
    return failure(
      "open_options_invalid",
      `REA_KUNA_COMMAND must be an absolute path; received ${command}. ${KUNA_COMMAND_REMEDIATION}`,
      "REA_KUNA_COMMAND",
    );

  const cacheRoot = environment.REA_KUNA_CACHE_DIR;
  if (cacheRoot !== undefined && !isAbsolute(cacheRoot))
    return failure(
      "open_options_invalid",
      `REA_KUNA_CACHE_DIR must be an absolute directory; received ${cacheRoot}.`,
      "REA_KUNA_CACHE_DIR",
    );

  const rawMaxBytes = environment.REA_KUNA_CACHE_MAX_BYTES;
  const cacheMaxBytes =
    rawMaxBytes === undefined
      ? DEFAULT_KUNA_CACHE_MAX_BYTES
      : positiveInteger(rawMaxBytes);
  if (
    cacheMaxBytes === undefined ||
    cacheMaxBytes < MINIMUM_KUNA_CACHE_MAX_BYTES ||
    cacheMaxBytes > MAXIMUM_KUNA_CACHE_MAX_BYTES
  )
    return failure(
      "open_options_invalid",
      `REA_KUNA_CACHE_MAX_BYTES must be a decimal byte count of at least ${String(MINIMUM_KUNA_CACHE_MAX_BYTES)}; received ${String(rawMaxBytes)}.`,
      "REA_KUNA_CACHE_MAX_BYTES",
    );

  const overrides = currentAnalysisOperationSnapshot()?.overrides;
  const projectTimeout = configuredTimeout(
    environment.REA_KUNA_PROJECT_TIMEOUT_MS,
    "REA_KUNA_PROJECT_TIMEOUT_MS",
    DEFAULT_KUNA_PROJECT_TIMEOUT_MS,
  );
  if (!projectTimeout.ok) return projectTimeout;
  if (overrides?.["kuna.project_timeout_ms"] === undefined) {
    const refused = refuseInvalidLaunch(
      environment.REA_KUNA_PROJECT_TIMEOUT_MS,
      "REA_KUNA_PROJECT_TIMEOUT_MS",
      projectTimeout.value,
    );
    if (!refused.ok) return refused;
  }
  const functionTimeout = configuredTimeout(
    environment.REA_KUNA_TIMEOUT_MS,
    "REA_KUNA_TIMEOUT_MS",
    DEFAULT_KUNA_FUNCTION_TIMEOUT_MS,
  );
  if (!functionTimeout.ok) return functionTimeout;
  if (overrides?.["kuna.function_timeout_ms"] === undefined) {
    const refused = refuseInvalidLaunch(
      environment.REA_KUNA_TIMEOUT_MS,
      "REA_KUNA_TIMEOUT_MS",
      functionTimeout.value,
    );
    if (!refused.ok) return refused;
  }

  const rawJobs = environment.REA_KUNA_JOBS;
  const jobs =
    rawJobs === undefined ? SERIAL_KUNA_JOBS : positiveInteger(rawJobs);
  if (jobs === undefined || jobs < SERIAL_KUNA_JOBS || jobs > MAXIMUM_KUNA_JOBS)
    return failure(
      "open_options_invalid",
      `REA_KUNA_JOBS must be an integer from ${String(SERIAL_KUNA_JOBS)} to ${String(MAXIMUM_KUNA_JOBS)}; received ${String(rawJobs)}.`,
      "REA_KUNA_JOBS",
    );

  const externalSpecs = qualifiedExternalSpecs(environment, platform);
  if (!externalSpecs.ok) return externalSpecs;
  return ok({
    command,
    cacheRoot: cacheRoot ?? defaultKunaCacheDirectory(environment, platform),
    cacheMaxBytes,
    projectTimeoutMs: projectTimeout.value.ms,
    projectTimeoutSource: projectTimeout.value.source,
    projectTimeoutLaunchValid: projectTimeout.value.launchValid,
    functionTimeoutMs: functionTimeout.value.ms,
    functionTimeoutSource: functionTimeout.value.source,
    functionTimeoutLaunchValid: functionTimeout.value.launchValid,
    jobs,
    platform,
    externalSpecs: externalSpecs.value,
  });
};
