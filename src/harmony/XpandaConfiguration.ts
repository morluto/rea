import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { err, ok, type Result } from "../domain/result.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import type { HarmonyAbcAnalysisAvailability } from "../ports/harmony/HarmonyAbcAnalysisPort.js";
import {
  harmonyAbcResultSchemas,
  type HarmonyAbcOperation,
} from "../domain/harmony/harmonyAbcAnalysis.js";
import {
  XPANDA_VERIFIED_VERSION,
  XPANDA_ADMITTED_MAJOR_VERSIONS,
  XPANDA_CHECKOUT_REMEDIATION,
  XPANDA_ROOT_REMEDIATION,
  XPANDA_ROOT_VARIABLE,
  XPANDA_UNSUPPORTED_HOST_REMEDIATION,
  XPANDA_VERSION_REMEDIATION,
} from "./XpandaRelease.js";
import { errorMessage } from "../kernel/errorMessage.js";

export interface XpandaConfiguration {
  readonly root: string;
  readonly serverEntry: string;
  readonly version: string;
}

type ConfigurationFailureCode =
  | "not_configured"
  | "unsupported_host"
  | "checkout_invalid"
  | "version_unresolved"
  | "version_unsupported";

export interface XpandaConfigurationFailure {
  readonly code: ConfigurationFailureCode;
  readonly reason: string;
  readonly remediation: string;
}

const failure = (
  code: ConfigurationFailureCode,
  reason: string,
): Result<never, XpandaConfigurationFailure> =>
  err({
    code,
    reason,
    remediation:
      code === "not_configured"
        ? XPANDA_ROOT_REMEDIATION
        : code === "unsupported_host"
          ? XPANDA_UNSUPPORTED_HOST_REMEDIATION
          : code === "version_unresolved" || code === "version_unsupported"
            ? XPANDA_VERSION_REMEDIATION
            : XPANDA_CHECKOUT_REMEDIATION,
  });

export const admitXpandaVersion = (
  version: unknown,
):
  | { readonly status: "admitted"; readonly version: string }
  | { readonly status: "unresolved"; readonly reason: string }
  | { readonly status: "unsupported"; readonly reason: string } => {
  if (
    typeof version !== "string" ||
    version.length === 0 ||
    version.length > 64
  )
    return {
      status: "unresolved",
      reason:
        "The configured xpanda checkout has no usable package.json version.",
    };
  const major = Number.parseInt(version.match(/^\d+/u)?.[0] ?? "", 10);
  if (!Number.isInteger(major))
    return {
      status: "unresolved",
      reason: `The configured xpanda checkout reports the non-numeric version ${version}.`,
    };
  if (!(XPANDA_ADMITTED_MAJOR_VERSIONS as readonly number[]).includes(major))
    return {
      status: "unsupported",
      reason: `The configured xpanda checkout reports ${version}; REA verified ${XPANDA_VERIFIED_VERSION} and admits ${XPANDA_ADMITTED_MAJOR_VERSIONS.join(".x and ")}.x only.`,
    };
  return { status: "admitted", version };
};

const XPANDA_MANIFEST_READ_BOUND_BYTES = 1024 * 1024;

const readXpandaVersion = async (
  root: string,
  signal?: AbortSignal,
): Promise<Result<string, XpandaConfigurationFailure>> => {
  const manifestPath = join(root, "package.json");
  signal?.throwIfAborted();
  let manifest: unknown;
  try {
    const text = await readFile(manifestPath, {
      encoding: "utf8",
      ...(signal === undefined ? {} : { signal }),
    });
    if (Buffer.byteLength(text) > XPANDA_MANIFEST_READ_BOUND_BYTES)
      throw new Error(
        `package.json exceeds the ${String(XPANDA_MANIFEST_READ_BOUND_BYTES)}-byte read bound`,
      );
    manifest = JSON.parse(text);
  } catch (cause: unknown) {
    signal?.throwIfAborted();
    return failure(
      "checkout_invalid",
      `The configured xpanda checkout has no readable package.json at ${manifestPath}: ${errorMessage(cause)}`,
    );
  }
  const admitted = admitXpandaVersion(
    (manifest as { version?: unknown } | null)?.version,
  );
  if (admitted.status === "unresolved")
    return failure("version_unresolved", admitted.reason);
  if (admitted.status === "unsupported")
    return failure("version_unsupported", admitted.reason);
  return ok(admitted.version);
};

const SERVER_ENTRY_CANDIDATES = [
  ["packages", "xpanda-mcp", "src", "server.ts"],
  ["src", "mcp", "server.ts"],
] as const;

const inspectXpandaCheckoutLayout = async (
  root: string,
): Promise<Result<string, XpandaConfigurationFailure>> => {
  let serverEntry: string | undefined;
  for (const candidates of SERVER_ENTRY_CANDIDATES) {
    const candidate = join(root, ...candidates);
    try {
      if ((await stat(candidate)).isFile()) {
        serverEntry = candidate;
        break;
      }
    } catch {}
  }
  if (serverEntry === undefined)
    return failure(
      "checkout_invalid",
      `The configured xpanda checkout has no readable MCP server entry at ${SERVER_ENTRY_CANDIDATES.map((candidates) => join(root, ...candidates)).join(" or ")}.`,
    );
  try {
    await access(
      join(root, "node_modules", "tsx", "package.json"),
      constants.R_OK,
    );
  } catch (cause: unknown) {
    return failure(
      "checkout_invalid",
      `The configured xpanda checkout has no readable tsx loader under node_modules: ${errorMessage(cause)}`,
    );
  }
  return ok(serverEntry);
};

export const resolveXpandaConfiguration = async (
  environment: Readonly<Record<string, string | undefined>>,
  options: {
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<Result<XpandaConfiguration, XpandaConfigurationFailure>> => {
  const { signal } = options;
  const platform = options.platform ?? HOST_PLATFORM.platform;
  signal?.throwIfAborted();
  if (platform !== "linux" && platform !== "darwin")
    return failure(
      "unsupported_host",
      `The xpanda provider requires Linux or macOS; ${platform} process-tree ownership is not verified.`,
    );
  const configured = environment[XPANDA_ROOT_VARIABLE];
  if (configured === undefined || configured.length === 0)
    return failure(
      "not_configured",
      `${XPANDA_ROOT_VARIABLE} is not set to an absolute xpanda checkout path.`,
    );
  if (!isAbsolute(configured))
    return failure(
      "not_configured",
      `${XPANDA_ROOT_VARIABLE} must be an absolute path; got ${configured}.`,
    );
  let root: string;
  try {
    root = await realpath(configured);
  } catch (cause: unknown) {
    return failure(
      "checkout_invalid",
      `${XPANDA_ROOT_VARIABLE} is unavailable: ${errorMessage(cause)}`,
    );
  }
  const layout = await inspectXpandaCheckoutLayout(root);
  if (!layout.ok) return layout;
  signal?.throwIfAborted();
  const version = await readXpandaVersion(root, signal);
  if (!version.ok) return version;
  return ok({
    root,
    serverEntry: layout.value,
    version: version.value,
  });
};

export type XpandaAvailability =
  | {
      readonly status: "available";
      readonly reason: null;
      readonly version: string;
    }
  | {
      readonly status: "unavailable";
      readonly code: ConfigurationFailureCode;
      readonly reason: string;
    };

export const inspectXpandaAvailability = async (
  environment: Readonly<Record<string, string | undefined>>,
  options: { readonly platform?: NodeJS.Platform } = {},
): Promise<XpandaAvailability> => {
  const resolved = await resolveXpandaConfiguration(
    environment,
    options.platform === undefined ? {} : { platform: options.platform },
  );
  if (!resolved.ok)
    return {
      status: "unavailable",
      code: resolved.error.code,
      reason: resolved.error.reason,
    };
  return {
    status: "available",
    reason: null,
    version: resolved.value.version,
  };
};

export const HARMONY_ABC_OPERATIONS = Object.keys(
  harmonyAbcResultSchemas,
) as readonly HarmonyAbcOperation[];

const XPANDA_LEGACY_OPERATIONS: readonly HarmonyAbcOperation[] = [
  "inspect_harmony_abc",
  "list_harmony_abc_classes",
  "decompile_harmony_abc_class",
  "decompile_harmony_abc",
  "disassemble_harmony_abc_method",
  "search_harmony_abc_strings",
];

export const inspectHarmonyAbcAvailability = async (
  environment: Readonly<Record<string, string | undefined>>,
  options: {
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<HarmonyAbcAnalysisAvailability> => {
  const resolved = await resolveXpandaConfiguration(environment, options);
  if (!resolved.ok)
    return {
      status: "unavailable",
      code:
        resolved.error.code === "unsupported_host"
          ? "unsupported_host"
          : resolved.error.code === "not_configured"
            ? "not_configured"
            : resolved.error.code === "checkout_invalid"
              ? "runtime_unavailable"
              : resolved.error.code === "version_unresolved"
                ? "version_unresolved"
                : "unsupported_version",
      reason: resolved.error.reason,
      remediation: resolved.error.remediation,
      diagnostics: { code: resolved.error.code },
    };
  const major = Number.parseInt(
    resolved.value.version.match(/^\d+/u)?.[0] ?? "",
    10,
  );
  return {
    status: "available",
    code: null,
    reason: null,
    diagnostics: { version: resolved.value.version },
    supportedOperations:
      major >= 3 ? HARMONY_ABC_OPERATIONS : XPANDA_LEGACY_OPERATIONS,
  };
};
