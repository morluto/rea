import { z } from "zod";

import { isRecord } from "../kernel/isRecord.js";
import { DOCTOR_PROVIDER_IDS } from "./doctorProviderIds.js";
import { redactExplicitText } from "./explicitSensitiveValues.js";
import { jsonValueSchema, type JsonValue } from "./jsonValue.js";
import { versionReportSchema } from "./versionReport.js";

/** Explicit schema/version marker carried by every serialized support report. */
export const SUPPORT_REPORT_SCHEMA_VERSION = "rea.support_report/v1";

/** Default categories excluded or redacted from a support report. */
export const SUPPORT_REPORT_EXCLUDED_BY_DEFAULT = Object.freeze([
  "credentials",
  "tokens",
  "target_paths",
  "local_paths",
  "usernames",
  "hostnames",
  "ambient_environment",
] as const);

/** Factual description of default redaction limits. */
export const SUPPORT_REPORT_REDACTION_LIMITATIONS =
  "Support reports exclude known local paths, usernames, hostnames, and ambient environment variables, and apply best-effort redaction to diagnostic text. Pattern redaction cannot guarantee universal secret detection; review the previewed report before sharing.";

const supportReportCheckClassificationSchema = z.enum([
  "healthy",
  "missing_dependency",
  "runtime_failure",
  "unsupported_host",
  "unsupported_target",
  "missing_analysis_engine",
  "unknown",
  "config_drift",
]);

export const supportReportCheckSchema = z.strictObject({
  name: z.string(),
  ok: z.boolean(),
  classification: supportReportCheckClassificationSchema,
  detail: z.string().optional(),
  remediation: z.string().optional(),
  details: z.record(z.string(), jsonValueSchema).optional(),
});

export type SupportReportCheck = z.infer<typeof supportReportCheckSchema>;

export const supportReportProviderSchema = z.strictObject({
  id: z.enum(DOCTOR_PROVIDER_IDS),
  configured: z.boolean().nullable(),
  available: z.boolean().nullable(),
  version: z.string().nullable(),
  checks: z.array(supportReportCheckSchema),
});

export type SupportReportProvider = z.infer<typeof supportReportProviderSchema>;

export const supportReportClientSchema = z.strictObject({
  client: z.string(),
  state: z.string(),
  scope: z.string().optional(),
  remediation: z.string().optional(),
});

export type SupportReportClient = z.infer<typeof supportReportClientSchema>;

export const supportReportSkillSchema = z.strictObject({
  state: z.enum(["aligned", "stale", "missing", "unmanaged", "unknown"]),
  installed_version: z.string().nullable(),
  installed_tool_count: z.number().int().nullable(),
  issue_kinds: z.array(z.string()).optional(),
  remediation: z.string().nullable(),
});

export type SupportReportSkill = z.infer<typeof supportReportSkillSchema>;

export const supportReportRequestedChecksSchema = z.strictObject({
  host: z.boolean(),
  skill: z.boolean(),
  clients: z.array(z.string()),
  providers: z.array(z.enum(DOCTOR_PROVIDER_IDS)),
});

/**
 * Redacted, machine-readable diagnostic report for support requests.
 * Every field is constructed from an explicit allowlist and sanitized through
 * {@link createSupportReportRedactor} before validation.
 */
export const supportReportSchema = z.strictObject({
  schema_version: z.literal(SUPPORT_REPORT_SCHEMA_VERSION),
  generated_at: z.string(),
  rea: z.strictObject({
    name: z.string(),
    version: z.string(),
    expected_skill_version: z.string(),
    sdk: z.strictObject({
      server: z.string(),
      client_test: z.string(),
      core: z.string(),
    }),
  }),
  runtime: versionReportSchema.shape.runtime,
  supported_runtime: versionReportSchema.shape.supported_runtime,
  platform: z.strictObject({
    os: z.string(),
    architecture: z.string(),
    os_version: z.string().nullable(),
  }),
  requested_checks: supportReportRequestedChecksSchema,
  readiness: z.strictObject({
    healthy: z.boolean().nullable(),
    checks: z.array(supportReportCheckSchema),
    providers: z.array(supportReportProviderSchema),
    clients: z.array(supportReportClientSchema),
    skill: supportReportSkillSchema.nullable(),
  }),
  redaction: z.strictObject({
    mode: z.literal("allowlist_and_redaction"),
    excluded_by_default: z.array(z.string()),
    limitations: z.string(),
  }),
});

export type SupportReport = z.infer<typeof supportReportSchema>;

/** Host context values redacted from any diagnostic string before serialization. */
export interface SupportReportRedactionContext {
  readonly homeDirectory?: string | undefined;
  readonly currentWorkingDirectory?: string | undefined;
  readonly temporaryDirectory?: string | undefined;
  readonly usernames?: readonly string[] | undefined;
  readonly hostnames?: readonly string[] | undefined;
  readonly configuredPaths?: readonly string[] | undefined;
  readonly sensitiveValues?: readonly string[] | undefined;
}

export interface SupportReportRedactor {
  redactText(value: string): string;
  redactDetails(
    details: Readonly<Record<string, JsonValue>> | undefined,
  ): Readonly<Record<string, JsonValue>> | undefined;
}

const REDACTED = "[REDACTED]";
const REDACTED_PATH = "[REDACTED_PATH]";
const REDACTED_USER = "[REDACTED_USER]";
const REDACTED_HOST = "[REDACTED_HOST]";
const REDACTED_KEY = "[REDACTED_KEY]";

/** Environment variable name patterns whose values are treated as secrets if echoed in diagnostics. */
const SENSITIVE_ENV_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PWD|KEY|APIKEY|AUTH|AUTHORIZATION|COOKIE|CREDENTIAL|CREDENTIALS|PRIVATE|HEADERS|BEARER|SESSION)(?:$|_)/iu;

/** Environment variable names that commonly carry local paths or profile directories. */
const PATH_ENV_NAMES: ReadonlySet<string> = new Set([
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "PWD",
  "OLDPWD",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "HOPPER_LAUNCHER_PATH",
  "GHIDRA_INSTALL_DIR",
  "JAVA_HOME",
  "REA_IDA_MCP_CONFIG",
  "REA_JADX_MCP_JAR",
  "REA_KUNA_COMMAND",
  "REA_KUNA_CACHE_DIR",
  "REA_ILSPY_CMD_PATH",
  "REA_GHIDRA_PROJECT_PATH",
  "REA_GHIDRA_NATIVEAOT_JAR",
  "REA_BUILD_COMPUTER_REA_ARCHIVE",
  "REA_DOCKER_COMMAND",
  "REA_AGENT_ENV_COMMAND",
  "KUNA_SPECS",
  "SLEIGHHOME",
]);

/** Environment variable names that commonly carry local usernames. */
const USERNAME_ENV_NAMES = ["USER", "LOGNAME", "USERNAME"] as const;

/** Environment variable names that commonly carry local hostnames. */
const HOSTNAME_ENV_NAMES = ["HOSTNAME", "COMPUTERNAME"] as const;

/** Safe report vocabulary terms that must never be corrupted by bare word-boundary redaction. */
const SAFE_REPORT_WORDS: ReadonlySet<string> = new Set([
  "rea",
  "node",
  "bun",
  "darwin",
  "linux",
  "win32",
  "freebsd",
  "arm64",
  "x64",
  "ia32",
  "healthy",
  "unknown",
  "aligned",
  "stale",
  "missing",
  "unmanaged",
  "drift",
  "manual",
  "invalid",
  "hopper",
  "ghidra",
  "ida",
  "jadx",
  "kuna",
  "codex",
  "cursor",
  "claude",
  "true",
  "false",
  "null",
  "host",
  "user",
  "root",
  "home",
  "path",
  "json",
  "error",
  "config",
  "setup",
  "doctor",
]);

/** Detail object keys dropped outright because they commonly hold paths, credentials, or environment data. */
const EXCLUDED_DETAIL_KEY =
  /(?:^|_)(?:path|paths|dir|directory|root|file|home|cwd|command|token|secret|password|passwd|key|auth|authorization|cookie|header|headers|credential|credentials|env|environment|user|username|host_name|hostname|target|url|uri|endpoint)(?:$|_)/iu;

const PEM_PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;

const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)([^\s/@"'`<>]+)@/giu;

const SENSITIVE_QUERY_PARAM =
  /([?&](?:access_?token|api_?key|apikey|auth|authorization|client_?secret|cookie|credential|key|passwd|password|pwd|secret|session|sig|signature|token)=)([^&#\s"'`<>]+)/giu;

const AUTH_HEADER =
  /\b((?:proxy-)?authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*([^\r\n"'`;]+)/giu;

const BEARER_OR_BASIC = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/gu;

const KNOWN_SECRET_TOKENS = [
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/gu,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/gu,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/gu,
  /\b(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/gu,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu,
  /\bAIza[0-9A-Za-z_-]{35}\b/gu,
  /\bnpm_[A-Za-z0-9]{20,}\b/gu,
  /\bpypi-[A-Za-z0-9_-]{20,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
] as const;

const SENSITIVE_KEY_VALUE =
  /\b([A-Za-z0-9._-]*(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth[_-]?token|client[_-]?secret|session[_-]?id|credential)[A-Za-z0-9._-]*)(\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;"'`)\]}]+)/giu;

const FILE_URL = /\bfile:\/\/[^\s"'`<>()[\]{},;]+/giu;
const WINDOWS_UNC_PATH = /\\\\[A-Za-z0-9._-]+\\[^\s"'`<>()[\]{},;]+/gu;
const WINDOWS_DRIVE_PATH =
  /(?<=^|[\s"'`([=,:;])[A-Za-z]:(?:\\|\/)[^\s"'`<>()[\]{},;]*/gu;
const TILDE_PATH =
  /(?<=^|[\s"'`([=,:;])~[A-Za-z0-9._-]*\/[^\s"'`<>()[\]{},;]*/gu;
const POSIX_ABSOLUTE_PATH =
  /(?<=^|[\s"'`([=,:;])\/(?!\/)(?:[^\s"'`<>()[\]{},;]*\/)?[^\s"'`<>()[\]{},;]+/gu;

const escapeRegex = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const trimTrailingPunctuation = (
  match: string,
): { readonly path: string; readonly suffix: string } => {
  const trailing = match.match(/[.;:]+$/u)?.[0] ?? "";
  return {
    path: trailing.length > 0 ? match.slice(0, -trailing.length) : match,
    suffix: trailing,
  };
};

const extractHomeUsernames = (path: string | undefined): readonly string[] => {
  if (path === undefined || path.length === 0) return [];
  const normalized = path.replaceAll("\\", "/");
  const match = normalized.match(/(?:^|\/)(?:Users|home)\/([^/]+)(?:\/|$)/iu);
  const candidate = match?.[1];
  return candidate === undefined || candidate.length === 0 ? [] : [candidate];
};

const distinctLongest = (
  values: readonly (string | undefined)[],
  minLength: number,
): readonly string[] =>
  [
    ...new Set(
      values
        .filter(
          (value): value is string =>
            value !== undefined && value.trim().length >= minLength,
        )
        .map((value) => value.trim()),
    ),
  ].sort((left, right) => right.length - left.length);

const expandPathSpellings = (
  paths: readonly (string | undefined)[],
): readonly string[] => {
  const variants: string[] = [];
  for (const raw of paths) {
    if (raw === undefined) continue;
    const trimmed = raw.trim().replace(/[\\/]+$/u, "");
    if (trimmed.length < 2) continue;
    variants.push(trimmed);
    const posix = trimmed.replaceAll("\\", "/");
    if (posix !== trimmed) variants.push(posix);
    const win = trimmed.replaceAll("/", "\\");
    if (win !== trimmed) variants.push(win);
  }
  return distinctLongest(variants, 2);
};

const buildWordPattern = (values: readonly string[]): RegExp | undefined => {
  const filtered = values.filter(
    (value) => value.length >= 3 && !SAFE_REPORT_WORDS.has(value.toLowerCase()),
  );
  if (filtered.length === 0) return undefined;
  return new RegExp(
    `(?<![A-Za-z0-9_])(?:${filtered.map(escapeRegex).join("|")})(?![A-Za-z0-9_])`,
    "gu",
  );
};

/**
 * Collect host-local context for support-report redaction without retaining any
 * ambient environment variables in the report itself.
 */
export const collectSupportReportRedactionContext = (input: {
  readonly homeDirectory?: string | undefined;
  readonly currentWorkingDirectory?: string | undefined;
  readonly temporaryDirectory?: string | undefined;
  readonly username?: string | undefined;
  readonly hostname?: string | undefined;
  readonly environment?: Readonly<NodeJS.ProcessEnv> | undefined;
  readonly additionalEnvironments?:
    | readonly (Readonly<NodeJS.ProcessEnv> | undefined)[]
    | undefined;
  readonly additionalPaths?: readonly (string | undefined)[] | undefined;
}): SupportReportRedactionContext => {
  const environments: readonly Readonly<NodeJS.ProcessEnv>[] = [
    ...(input.environment === undefined ? [] : [input.environment]),
    ...(input.additionalEnvironments ?? []).filter(
      (env): env is Readonly<NodeJS.ProcessEnv> => env !== undefined,
    ),
  ];
  const configuredPaths: string[] = [];
  const sensitiveValues: string[] = [];
  const usernames: string[] = [];
  const hostnames: string[] = [];

  if (input.username !== undefined) usernames.push(input.username);
  if (input.hostname !== undefined) hostnames.push(input.hostname);
  usernames.push(...extractHomeUsernames(input.homeDirectory));

  for (const path of input.additionalPaths ?? []) {
    if (path === undefined || path.trim().length < 2) continue;
    configuredPaths.push(path);
    usernames.push(...extractHomeUsernames(path));
  }

  for (const env of environments) {
    for (const name of USERNAME_ENV_NAMES) {
      const value = env[name];
      if (value !== undefined) usernames.push(value);
    }
    for (const name of HOSTNAME_ENV_NAMES) {
      const value = env[name];
      if (value !== undefined) hostnames.push(value);
    }
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined || value.trim().length === 0) continue;
      if (PATH_ENV_NAMES.has(name.toUpperCase())) {
        configuredPaths.push(value);
        usernames.push(...extractHomeUsernames(value));
      }
      if (SENSITIVE_ENV_NAME.test(name) && value.trim().length >= 4) {
        sensitiveValues.push(value.trim());
      }
    }
  }

  return {
    homeDirectory: input.homeDirectory,
    currentWorkingDirectory: input.currentWorkingDirectory,
    temporaryDirectory: input.temporaryDirectory,
    usernames: distinctLongest(usernames, 1),
    hostnames: distinctLongest(hostnames, 1),
    configuredPaths: distinctLongest(configuredPaths, 2),
    sensitiveValues: distinctLongest(sensitiveValues, 4),
  };
};

/** Build a deterministic redactor for support-report diagnostic prose and details. */
export const createSupportReportRedactor = (
  context: SupportReportRedactionContext = {},
): SupportReportRedactor => {
  const sensitiveLiterals = distinctLongest(context.sensitiveValues ?? [], 4);
  const pathPrefixes = expandPathSpellings([
    context.homeDirectory,
    context.currentWorkingDirectory,
    context.temporaryDirectory,
    ...(context.configuredPaths ?? []),
  ]);
  const pathPrefixPattern =
    pathPrefixes.length === 0
      ? undefined
      : new RegExp(
          `(?:${pathPrefixes.map(escapeRegex).join("|")})(?:[^\\s"'` +
            "`" +
            `<>()[\\]{},;]*)`,
          "gu",
        );
  const userPattern = buildWordPattern(
    distinctLongest(
      [
        ...(context.usernames ?? []),
        ...extractHomeUsernames(context.homeDirectory),
      ],
      3,
    ),
  );
  const hostPattern = buildWordPattern(
    distinctLongest(context.hostnames ?? [], 3),
  );

  const redactText = (input: string): string => {
    if (input.length === 0) return input;
    let text = input;

    // 1. Explicit sensitive literals and PEM blocks first.
    text = text.replace(PEM_PRIVATE_KEY, REDACTED_KEY);
    if (sensitiveLiterals.length > 0)
      text = redactExplicitText(text, sensitiveLiterals, {
        replacement: REDACTED,
      });

    // 2. Transport credentials, URL userinfo/query secrets, and known token shapes.
    text = text.replace(URL_USERINFO, `$1${REDACTED}@`);
    text = text.replace(SENSITIVE_QUERY_PARAM, `$1${REDACTED}`);
    text = text.replace(AUTH_HEADER, `$1: ${REDACTED}`);
    text = text.replace(BEARER_OR_BASIC, `$1 ${REDACTED}`);
    for (const pattern of KNOWN_SECRET_TOKENS)
      text = text.replace(pattern, REDACTED);
    text = text.replace(SENSITIVE_KEY_VALUE, `$1$2${REDACTED}`);

    // 3. Explicit host/configured paths (including paths with spaces) and general local paths.
    if (pathPrefixPattern !== undefined)
      text = text.replace(pathPrefixPattern, (match) => {
        const { suffix } = trimTrailingPunctuation(match);
        return `${REDACTED_PATH}${suffix}`;
      });
    text = text.replace(FILE_URL, (match) => {
      const { suffix } = trimTrailingPunctuation(match);
      return `${REDACTED_PATH}${suffix}`;
    });
    text = text.replace(WINDOWS_UNC_PATH, (match) => {
      const { suffix } = trimTrailingPunctuation(match);
      return `${REDACTED_PATH}${suffix}`;
    });
    text = text.replace(WINDOWS_DRIVE_PATH, (match) => {
      const { suffix } = trimTrailingPunctuation(match);
      return `${REDACTED_PATH}${suffix}`;
    });
    text = text.replace(TILDE_PATH, (match) => {
      const { suffix } = trimTrailingPunctuation(match);
      return `${REDACTED_PATH}${suffix}`;
    });
    text = text.replace(POSIX_ABSOLUTE_PATH, (match) => {
      const { path, suffix } = trimTrailingPunctuation(match);
      return path.length <= 1 ? match : `${REDACTED_PATH}${suffix}`;
    });

    // 4. Local usernames and hostnames as standalone tokens.
    if (userPattern !== undefined)
      text = text.replace(userPattern, REDACTED_USER);
    if (hostPattern !== undefined)
      text = text.replace(hostPattern, REDACTED_HOST);

    // 5. Final pass on explicit sensitive values so replacement edges cannot recreate one.
    if (sensitiveLiterals.length > 0)
      text = redactExplicitText(text, sensitiveLiterals, {
        replacement: REDACTED,
      });

    return text;
  };

  const redactJsonValue = (value: JsonValue): JsonValue => {
    if (typeof value === "string") return redactText(value);
    if (Array.isArray(value)) return value.map(redactJsonValue);
    if (isRecord(value)) {
      const sanitized: Record<string, JsonValue> = {};
      for (const [key, entry] of Object.entries(value)) {
        if (EXCLUDED_DETAIL_KEY.test(key)) continue;
        sanitized[key] = redactJsonValue(entry as JsonValue);
      }
      return sanitized;
    }
    return value;
  };

  const redactDetails = (
    details: Readonly<Record<string, JsonValue>> | undefined,
  ): Readonly<Record<string, JsonValue>> | undefined => {
    if (details === undefined) return undefined;
    const sanitized: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(details)) {
      if (EXCLUDED_DETAIL_KEY.test(key)) continue;
      sanitized[key] = redactJsonValue(value);
    }
    return Object.keys(sanitized).length === 0 ? undefined : sanitized;
  };

  return { redactText, redactDetails };
};
