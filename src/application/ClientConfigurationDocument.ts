import { appendAll } from "../domain/appendAll.js";
import { CordisDocumentError } from "./DshCordisYaml.js";
import {
  GROK_DISABLED_SERVERS_KEY,
  parseClientToml,
  serializeCodexConfiguration,
  serializeGrokConfiguration,
} from "./ClientConfigurationToml.js";
import {
  serializeVibeConfiguration,
  VibeConfigurationEditError,
} from "./VibeConfigurationToml.js";
import {
  GooseConfigurationYamlError,
  parseGooseConfigurationYaml,
  stringifyGooseConfigurationYaml,
  editGooseConfigurationYaml,
} from "./GooseConfigurationYaml.js";

import {
  parseDshCordisDocument,
  serializeDshDocument,
  editDshDocument,
  dshClientRegistrationEntry,
} from "./DshCordisPatch.js";
import {
  editHermesConfigurationYaml,
  HermesConfigurationEditError,
  parseHermesConfigurationYaml,
  stringifyHermesConfigurationYaml,
} from "./HermesConfigurationYaml.js";
import {
  applyEdits,
  createScanner,
  format as formatJson,
  getNodeValue,
  parseTree,
  printParseErrorCode,
  type Edit,
  type Node,
  type ParseError,
  type SyntaxKind,
} from "jsonc-parser";
import { z } from "zod";

import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import type { SetupClient } from "./SupportedClients.js";
import {
  clientConfigurationRecordSchema,
  isEmptyClientConfigurationText,
} from "./ClientConfigurationValues.js";

export type ClientConfigurationFormat =
  | NonNullable<SetupClient["format"]>
  | "copilot_cli_project";
type ClientServersKey =
  | "mcp_servers"
  | "mcpServers"
  | "mcp"
  | "servers"
  | "amp.mcpServers"
  | "context_servers"
  | "extensions";

export type ClientRegistrationDialect =
  | ClientConfigurationFormat
  | "opencode_v2";

export const MUSE_SETTINGS_SCHEMA_VERSION = 1;

export const clientConfigurationEnvironmentKey = (
  dialect: ClientRegistrationDialect,
): ClientConfigurationDocument["environmentKey"] =>
  dialect === "opencode" ||
  dialect === "opencode_v2" ||
  dialect === "fx" ||
  dialect === "kilo"
    ? "environment"
    : dialect === "goose"
      ? "envs"
      : "env";

export const clientServerRowsReplace = (
  dialect: ClientRegistrationDialect | undefined,
) => dialect === "opencode_v2" || dialect === "mastracode";

export interface ClientConfigurationDocument {
  readonly document: Record<string, unknown>;
  readonly requiresRewrite?: true;
  readonly servers: Record<string, unknown>;
  readonly serversPath: readonly string[];
  readonly dialect: ClientRegistrationDialect;
  readonly environmentKey: "env" | "environment" | "envs";
  readonly legacyServers: Record<string, unknown>;
  readonly legacyServersKey?: string;
  readonly duplicateServers?: Readonly<Record<string, readonly unknown[]>>;
  readonly claudeDisabledServers?: readonly string[];
}

export interface ClaudeCodeProjectSelection {
  readonly directory: string;
  readonly mode: "local" | "effective";
}

export const clientConfigurationHasRequiredVersion = ({
  dialect,
  document,
}: ClientConfigurationDocument): boolean =>
  dialect !== "muse" ||
  document.schema_version === MUSE_SETTINGS_SCHEMA_VERSION;

export interface ClientInlineConfiguration {
  readonly origin: string;
  readonly path?: string;
  /** Why messages must not present these files as administrator-owned. */
  readonly caution?: string;
  readonly documents: readonly (ClientConfigurationDocument & {
    readonly readOnlyPath?: string;
  })[];
}

export const clientConfigurationServersKey = (
  format: ClientConfigurationFormat,
): ClientServersKey => {
  switch (format) {
    case "toml":
    case "grok":
    case "vibe":
    case "hermes":
      return "mcp_servers";
    case "opencode":
    case "zcode":
    case "kilo":
      return "mcp";
    case "amp":
      return "amp.mcpServers";
    case "zed":
      return "context_servers";
    case "goose":
      return "extensions";
    case "vscode":
      return "servers";
    default:
      return "mcpServers";
  }
};

type ClientConfigurationReader =
  | { readonly syntax: "toml" }
  | {
      readonly syntax: "yaml";
      readonly parse?: (text: string) => unknown;
    }
  | {
      readonly syntax: "json";
      readonly native: "json" | "jsonc";
      readonly repairsJsonc?: true;
      readonly bom: "accept" | "reject";
      readonly emptyFile: "no-settings" | "reject";
    };

const JSONC_READER = {
  syntax: "json",
  native: "jsonc",
  bom: "accept",
  emptyFile: "no-settings",
} as const satisfies ClientConfigurationReader;
const STRICT_JSON_REPAIRED_READER = {
  syntax: "json",
  native: "json",
  repairsJsonc: true,
  bom: "accept",
  emptyFile: "no-settings",
} as const satisfies ClientConfigurationReader;
const STRICT_JSON_READER = {
  syntax: "json",
  native: "json",
  bom: "reject",
  emptyFile: "no-settings",
} as const satisfies ClientConfigurationReader;

const CLIENT_CONFIGURATION_READERS = {
  json: JSONC_READER,
  vscode: JSONC_READER,
  opencode: JSONC_READER,
  commandcode: JSONC_READER,
  omp: JSONC_READER,
  amp: JSONC_READER,
  zed: JSONC_READER,
  kilo: JSONC_READER,
  copilot_cli: STRICT_JSON_REPAIRED_READER,
  copilot_cli_project: STRICT_JSON_REPAIRED_READER,
  fx: STRICT_JSON_REPAIRED_READER,
  // Claude Code loads `.claude.json` with strict JSON.parse after a UTF-8 BOM,
  // so comments and trailing commas it rejects must not be admitted as JSONC.
  claude_code: { ...STRICT_JSON_READER, bom: "accept" },
  muse: STRICT_JSON_READER,
  kimi: STRICT_JSON_READER,
  lm_studio: STRICT_JSON_READER,
  mastracode: STRICT_JSON_READER,
  zcode: STRICT_JSON_READER,
  pi: { ...STRICT_JSON_READER, emptyFile: "reject" },
  zcode_fallback: { ...STRICT_JSON_READER, emptyFile: "reject" },
  toml: { syntax: "toml" },
  grok: { syntax: "toml" },
  vibe: { syntax: "toml" },
  goose: { syntax: "yaml", parse: parseGooseConfigurationYaml },
  hermes: { syntax: "yaml", parse: parseHermesConfigurationYaml },
  dsh: { syntax: "yaml" },
} as const satisfies Record<
  Exclude<ClientConfigurationFormat, "unsupported">,
  ClientConfigurationReader
>;

const clientConfigurationReader = (
  format: Exclude<ClientConfigurationFormat, "unsupported">,
): ClientConfigurationReader => CLIENT_CONFIGURATION_READERS[format];

export const clientConfigurationSyntaxName = (
  format: Exclude<ClientConfigurationFormat, "unsupported">,
): "JSON" | "JSONC" | "TOML" | "YAML" => {
  const reader = clientConfigurationReader(format);
  if (reader.syntax === "toml") return "TOML";
  if (reader.syntax === "yaml") return "YAML";
  return reader.native === "json" && reader.repairsJsonc !== true
    ? "JSON"
    : "JSONC";
};

const linePosition = (text: string, offset: number): string => {
  const lines = text.slice(0, offset).split(/\r\n|\n|\r/u);
  return `line ${lines.length} column ${lines.at(-1)!.length + 1}`;
};

const JSONC_PROBLEMS: Readonly<Record<string, string>> = {
  InvalidSymbol: "unexpected text",
  InvalidNumberFormat: "a number is not written correctly",
  PropertyNameExpected: "expected a name in double quotes",
  ValueExpected: "a value is missing",
  ColonExpected: "a colon (:) is missing",
  CommaExpected: "a comma (,) is missing",
  CloseBraceExpected: "a closing brace (}) is missing",
  CloseBracketExpected: "a closing bracket (]) is missing",
  EndOfFileExpected: "there is extra text after the end of the settings",
  UnexpectedEndOfComment: "a comment is not closed",
  UnexpectedEndOfString: "a closing quote is missing",
};

const jsoncProblem = (error: ParseError["error"]): string => {
  const code = printParseErrorCode(error);
  return JSONC_PROBLEMS[code] ?? code;
};

const parseDocument = (
  text: string,
  format: Exclude<ClientConfigurationFormat, "unsupported">,
  root = "The configuration root",
): Pick<ClientConfigurationDocument, "document" | "requiresRewrite"> => {
  const reader = clientConfigurationReader(format);
  if (reader.syntax === "toml")
    return { document: requireObject(parseClientToml(text), root) };
  const repair = reader.syntax === "json" && reader.repairsJsonc === true;
  if (hasNoClientSettings(text, reader))
    return repair ? { document: {}, requiresRewrite: true } : { document: {} };
  if (reader.syntax === "yaml") {
    if (reader.parse === undefined)
      throw new TypeError(`${format} configuration has a dedicated parser`);
    return { document: requireObject(reader.parse(text), root) };
  }
  if (reader.native === "json") {
    const input =
      !repair && reader.bom === "accept" ? text.replace(/^\uFEFF/, "") : text;
    try {
      return { document: requireObject(JSON.parse(input), root) };
    } catch (cause: unknown) {
      if (!repair || !(cause instanceof SyntaxError)) throw cause;
    }
  }
  const errors: ParseError[] = [];
  const jsonText = text.startsWith("\uFEFF") ? ` ${text.slice(1)}` : text;
  const tree = parseTree(jsonText, errors, { allowTrailingComma: true });
  const firstError = errors[0];
  if (firstError !== undefined)
    throw new SyntaxError(
      `Invalid JSON/JSONC at ${linePosition(jsonText, firstError.offset)}: ${jsoncProblem(firstError.error)}`,
    );
  return {
    document: requireObject(
      tree === undefined ? undefined : getNodeValue(tree),
      root,
    ),
    ...(repair ? { requiresRewrite: true } : {}),
  };
};

class ClientConfigurationShapeError extends TypeError {}

const requireObject = (
  value: unknown,
  description: string,
): Record<string, unknown> => {
  const parsed = clientConfigurationRecordSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new ClientConfigurationShapeError(`${description} must be an object`, {
    cause: parsed.error,
  });
};

const zcodeFallbackKey = clientConfigurationServersKey("zcode_fallback");
const zcodeServersPath = [
  clientConfigurationServersKey("zcode"),
  "servers",
] as const;

const parseZcodeFallbackConfiguration = (
  text: string,
): ClientConfigurationDocument => {
  const { document } = parseDocument(
    text,
    "zcode_fallback",
    "ZCode fallback root",
  );
  return {
    document,
    servers:
      document[zcodeFallbackKey] === undefined
        ? {}
        : requireObject(
            document[zcodeFallbackKey],
            "ZCode fallback mcpServers",
          ),
    serversPath: [zcodeFallbackKey],
    dialect: "zcode_fallback",
    environmentKey: "env",
    legacyServers: {},
  };
};

const OPENCODE_V2_MCP_SETTINGS = new Set(["servers", "timeout"]);

const fxConfigurationServersKey = (
  document: Record<string, unknown>,
): "mcp" | "mcpServers" => {
  const legacy = Object.hasOwn(document, "mcp");
  if (legacy && Object.hasOwn(document, "mcpServers"))
    throw new ClientConfigurationShapeError(
      'Fx profile contains both "mcp" and "mcpServers". Consolidate these into one server table before registering so existing servers remain visible.',
    );
  return legacy ? "mcp" : "mcpServers";
};

const claudeProjectObject = (
  value: unknown,
  label: string,
): Record<string, unknown> => {
  if (value === undefined) return {};
  const parsed = clientConfigurationRecordSchema.safeParse(value);
  if (!parsed.success)
    throw new ClientConfigurationShapeError(`${label} must be an object`, {
      cause: parsed.error,
    });
  return parsed.data;
};

const readClaudeCodeProject = (
  document: Record<string, unknown>,
  selection: ClaudeCodeProjectSelection,
  ambiguity: "refuse" | "preserve",
): ClientConfigurationDocument => {
  const projects = claudeProjectObject(
    document.projects,
    "Claude Code projects",
  );
  const project = claudeProjectObject(
    projects[selection.directory],
    "Claude Code selected project",
  );
  const servers = claudeProjectObject(
    project.mcpServers,
    "Claude Code local mcpServers",
  );
  const local =
    selection.mode === "local" ||
    Object.hasOwn(servers, PRODUCT_IDENTITY.mcpServerKey);
  const disabled = project.disabledMcpServers;
  const policy = z
    .array(z.string())
    .safeParse(disabled === undefined ? [] : disabled);
  if (ambiguity === "refuse" && !policy.success)
    throw new ClientConfigurationShapeError(
      "Claude Code disabledMcpServers must be an array of strings",
      { cause: policy.error },
    );
  return {
    document,
    servers: local
      ? servers
      : claudeProjectObject(document.mcpServers, "Claude Code user mcpServers"),
    serversPath: local
      ? ["projects", selection.directory, "mcpServers"]
      : ["mcpServers"],
    dialect: "claude_code",
    environmentKey: "env",
    legacyServers: {},
    ...(policy.success ? { claudeDisabledServers: policy.data } : {}),
  };
};

const copilotServerLike = (value: unknown): boolean => {
  const entry = clientConfigurationRecordSchema.safeParse(value);
  return (
    entry.success &&
    [entry.data.command, entry.data.url].some(
      (value) => typeof value === "string" && value.trim().length > 0,
    )
  );
};

const readClientDocument = (
  text: string,
  format: Exclude<ClientConfigurationFormat, "unsupported">,
  ambiguity: "refuse" | "preserve" = "refuse",
  claudeProject?: ClaudeCodeProjectSelection,
): ClientConfigurationDocument => {
  if (format === "zcode_fallback") return parseZcodeFallbackConfiguration(text);
  if (format === "dsh") return parseDshCordisDocument(text);
  const { document, requiresRewrite } = parseDocument(text, format);
  if (format === "claude_code" && claudeProject !== undefined) {
    const local = readClaudeCodeProject(document, claudeProject, ambiguity);
    return {
      ...local,
      ...(requiresRewrite === undefined ? {} : { requiresRewrite }),
    };
  }
  if (format === "vibe") return parseVibeConfigurationDocument(document);
  if (
    format === "copilot_cli_project" &&
    !Object.hasOwn(document, "mcpServers")
  ) {
    const wrapper = clientConfigurationRecordSchema.safeParse(document.servers);
    if (
      wrapper.success &&
      !copilotServerLike(wrapper.data) &&
      Object.values(wrapper.data).some(copilotServerLike)
    )
      throw new ClientConfigurationShapeError(
        'Copilot CLI reads mcpServers or a bare server map, not the VS Code "servers" wrapper. Select --agent vscode for that document.',
      );
    const entries = Object.entries(document).filter(
      ([name, value]) =>
        name === PRODUCT_IDENTITY.mcpServerKey || copilotServerLike(value),
    );
    if (entries.length > 0)
      return {
        document,
        ...(requiresRewrite === undefined ? {} : { requiresRewrite }),
        servers: Object.fromEntries(entries),
        serversPath: [],
        dialect: format,
        environmentKey: "env",
        legacyServers: {},
      };
  }
  const environmentKey = clientConfigurationEnvironmentKey(format);
  const serversKey =
    format === "fx"
      ? fxConfigurationServersKey(document)
      : // A Muse document that already uses the legacy table keeps it: writing the
        // canonical table beside it would leave both present, which is the state that
        // disables MCP for the session.
        format === "muse" &&
          document.mcpServers === undefined &&
          document.mcp_servers !== undefined
        ? "mcp_servers"
        : clientConfigurationServersKey(format);
  if (
    format === "muse" &&
    ambiguity === "refuse" &&
    document.mcpServers !== undefined &&
    document.mcp_servers !== undefined
  )
    throw new ClientConfigurationShapeError(
      `Muse Code holds both "mcpServers" and the legacy "mcp_servers"; it disables MCP for the session when both exist, so REA will not choose one. Keep a single table (preferably "mcpServers") and run setup again.`,
    );
  if (
    format === "muse" &&
    ambiguity === "refuse" &&
    Object.hasOwn(document, "schema_version") &&
    document.schema_version !== MUSE_SETTINGS_SCHEMA_VERSION
  )
    throw new ClientConfigurationShapeError(
      `Muse Code requires "schema_version": 1, and this settings file stores ${JSON.stringify(document.schema_version)}. Set it to 1 and run setup again.`,
    );
  const value = document[serversKey];
  const servers =
    value === undefined ? {} : requireObject(value, `"${serversKey}"`);
  if (format === "zcode") {
    const nested = servers[zcodeServersPath[1]];
    return {
      document,
      servers:
        nested === undefined
          ? {}
          : requireObject(nested, `"${serversKey}.servers"`),
      serversPath: zcodeServersPath,
      dialect: format,
      environmentKey,
      legacyServers: {},
    };
  }
  const native = servers.servers;
  if (
    format !== "opencode" ||
    native === undefined ||
    (typeof native === "object" &&
      native !== null &&
      "type" in native &&
      typeof native.type === "string")
  ) {
    const legacyRows =
      format === "muse" &&
      ambiguity === "preserve" &&
      serversKey !== "mcp_servers"
        ? document.mcp_servers
        : undefined;
    return {
      document,
      ...(requiresRewrite === undefined ? {} : { requiresRewrite }),
      servers,
      serversPath: [serversKey],
      dialect: format,
      environmentKey,
      legacyServers:
        legacyRows === undefined
          ? {}
          : requireObject(legacyRows, '"mcp_servers"'),
      ...(legacyRows === undefined ? {} : { legacyServersKey: "mcp_servers" }),
    };
  }
  return {
    document,
    servers: requireObject(native, `"${serversKey}.servers"`),
    serversPath: [serversKey, "servers"],
    dialect: "opencode_v2",
    environmentKey,
    legacyServersKey: serversKey,
    legacyServers: Object.fromEntries(
      Object.entries(servers).filter(
        ([name]) => !OPENCODE_V2_MCP_SETTINGS.has(name),
      ),
    ),
  };
};

type NativeDocumentError =
  | CordisDocumentError
  | GooseConfigurationYamlError
  | HermesConfigurationEditError
  | VibeConfigurationEditError;

interface NativeDocumentFailure {
  readonly kind: "document";
  readonly detail: string;
  readonly cause: NativeDocumentError;
}

const isNativeDocumentError = (cause: unknown): cause is NativeDocumentError =>
  cause instanceof CordisDocumentError ||
  cause instanceof GooseConfigurationYamlError ||
  cause instanceof HermesConfigurationEditError ||
  cause instanceof VibeConfigurationEditError;

export type ClientConfigurationParseFailure =
  | NativeDocumentFailure
  | {
      readonly kind: "unsupported" | "syntax" | "shape";
      readonly detail: string;
      readonly cause?: unknown;
    };

export const parseClientConfiguration = (
  text: string,
  format: ClientConfigurationFormat | undefined,
  ambiguity: "refuse" | "preserve" = "refuse",
  claudeProject?: ClaudeCodeProjectSelection,
): Result<ClientConfigurationDocument, ClientConfigurationParseFailure> => {
  if (format === undefined || format === "unsupported")
    return err({
      kind: "unsupported",
      detail: "client does not have a supported MCP config format",
    });
  try {
    return ok(readClientDocument(text, format, ambiguity, claudeProject));
  } catch (cause: unknown) {
    if (isNativeDocumentError(cause))
      return err({ kind: "document", detail: cause.message, cause });
    return err({
      kind: cause instanceof ClientConfigurationShapeError ? "shape" : "syntax",
      detail: errorMessage(cause),
      cause,
    });
  }
};

export const openCodeDisabled = (
  { enabled, disabled }: Record<string, unknown>,
  dialect: "opencode" | "opencode_v2",
): unknown =>
  dialect === "opencode" && enabled !== undefined
    ? typeof enabled === "boolean"
      ? !enabled
      : enabled
    : disabled;

export const effectiveClientServer = (
  parsed: ClientConfigurationDocument,
  name: string,
): unknown => {
  const native = Object.hasOwn(parsed.servers, name);
  const value = native
    ? parsed.servers[name]
    : Object.hasOwn(parsed.legacyServers, name)
      ? parsed.legacyServers[name]
      : undefined;
  if (parsed.dialect === "copilot_cli_project")
    return copilotServerLike(value) ? value : undefined;
  if (
    (parsed.dialect !== "opencode" && parsed.dialect !== "opencode_v2") ||
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  )
    return value;
  const entry = value as Record<string, unknown>;
  const disabled = openCodeDisabled(
    entry,
    parsed.dialect === "opencode_v2" && native ? "opencode_v2" : "opencode",
  );
  const { enabled: _enabled, disabled: _disabled, ...registration } = entry;
  return disabled === undefined ? registration : { ...registration, disabled };
};

export const clientServerForEdit = (
  parsed: ClientConfigurationDocument,
  name: string,
): unknown =>
  Object.hasOwn(parsed.servers, name)
    ? parsed.servers[name]
    : parsed.dialect === "opencode_v2"
      ? effectiveClientServer(parsed, name)
      : undefined;

const parseVibeConfigurationDocument = (
  document: Record<string, unknown>,
): ClientConfigurationDocument => {
  if (
    document.enable_mcp !== undefined &&
    typeof document.enable_mcp !== "boolean"
  )
    throw new ClientConfigurationShapeError(
      'Mistral Vibe CLI setting "enable_mcp" must be a boolean',
    );
  const raw = document.mcp_servers;
  const servers: Record<string, unknown> = Object.create(null);
  const duplicates: Record<string, unknown[]> = Object.create(null);
  if (raw !== undefined) {
    if (!Array.isArray(raw))
      throw new ClientConfigurationShapeError(
        '"mcp_servers" must be an array of tables',
      );
    for (const entry of raw) {
      const table = requireObject(entry, 'Each "mcp_servers" entry');
      if (typeof table.name !== "string" || table.name.trim().length === 0)
        throw new ClientConfigurationShapeError(
          'Each "mcp_servers" entry must define a non-empty string "name"',
        );
      if (Object.hasOwn(servers, table.name))
        (duplicates[table.name] ??= []).push(servers[table.name]);
      servers[table.name] = table;
    }
  }
  return {
    document,
    servers,
    serversPath: ["mcp_servers"],
    dialect: "vibe",
    environmentKey: "env",
    legacyServers: {},
    ...(Object.keys(duplicates).length === 0
      ? {}
      : { duplicateServers: duplicates }),
  };
};

export const withClientServers = (
  parsed: ClientConfigurationDocument,
  servers: Record<string, unknown>,
  platform: NodeJS.Platform,
  removeLegacy?: string,
): Record<string, unknown> => {
  if (parsed.dialect === "dsh")
    return Object.hasOwn(servers, PRODUCT_IDENTITY.mcpServerKey)
      ? editDshDocument(parsed, {
          desired: clientConfigurationRecordSchema.parse(
            servers[PRODUCT_IDENTITY.mcpServerKey],
          ),
          platform,
        })
      : editDshDocument(parsed);
  if (parsed.dialect === "vibe")
    return withVibeServers(parsed.document, servers);
  if (parsed.serversPath.length === 0) {
    const document = { ...parsed.document, ...servers };
    for (const key of Object.keys(parsed.servers))
      if (!Object.hasOwn(servers, key)) delete document[key];
    return document;
  }
  const [key = "", nested, leaf] = parsed.serversPath;
  const outerValue = parsed.document[key];
  const outer =
    outerValue === undefined
      ? {}
      : clientConfigurationRecordSchema.parse(outerValue);
  const nestedRecord =
    nested === undefined || leaf === undefined || outer[nested] === undefined
      ? {}
      : clientConfigurationRecordSchema.parse(outer[nested]);
  const nestedValue =
    leaf === undefined ? servers : { ...nestedRecord, [leaf]: servers };
  const document = {
    ...parsed.document,
    [key]: nested === undefined ? servers : { ...outer, [nested]: nestedValue },
  };
  if (removeLegacy === undefined) return document;
  const legacyPath = legacyClientServerPath(parsed, removeLegacy);
  if (legacyPath?.length === 1) delete document[removeLegacy];
  else if (legacyPath !== undefined) {
    const legacyKey = legacyPath[0]!;
    const legacy = clientConfigurationRecordSchema.parse(document[legacyKey]);
    delete legacy[removeLegacy];
    document[legacyKey] = legacy;
  }
  return document;
};

const withVibeServers = (
  document: Record<string, unknown>,
  servers: Record<string, unknown>,
): Record<string, unknown> => {
  const key = PRODUCT_IDENTITY.mcpServerKey;
  const existing = Array.isArray(document.mcp_servers)
    ? document.mcp_servers
    : [];
  const next: unknown[] = [];
  let inserted = false;
  const desired = Object.hasOwn(servers, key) ? servers[key] : undefined;
  for (const item of existing) {
    const table = clientConfigurationRecordSchema.safeParse(item);
    if (table.success && table.data.name === key) {
      if (desired !== undefined && !inserted) {
        next.push(desired);
        inserted = true;
      }
      continue;
    }
    next.push(item);
  }
  if (desired !== undefined && !inserted) next.push(desired);
  if (next.length === 0) {
    const { mcp_servers: removed, ...rest } = document;
    void removed;
    return rest;
  }
  return { ...document, mcp_servers: next };
};

const valueAt = (
  document: Record<string, unknown>,
  path: readonly string[],
): unknown => {
  let current: unknown = document;
  for (const key of path) {
    const object = clientConfigurationRecordSchema.safeParse(current);
    if (!object.success || !Object.hasOwn(object.data, key)) return undefined;
    current = object.data[key];
  }
  return current;
};

const grokServerListedDisabled = (
  document: Record<string, unknown>,
  serverKey: string,
): boolean =>
  Array.isArray(document[GROK_DISABLED_SERVERS_KEY]) &&
  document[GROK_DISABLED_SERVERS_KEY].includes(serverKey);

export const OMP_DISABLED_SERVERS_KEY = "disabledServers";

const ompServerListedDisabled = (
  document: Record<string, unknown>,
  serverKey: string,
): boolean => {
  const listed = document[OMP_DISABLED_SERVERS_KEY];
  return Array.isArray(listed) && listed.includes(serverKey);
};

const OMP_ENABLED_SERVERS_KEY = "enabledServers";

export const clientServerForcedEnabled = (
  parsed: ClientConfigurationDocument,
  serverKey: string,
): boolean => {
  if (parsed.dialect !== "omp") return false;
  const listed = parsed.document[OMP_ENABLED_SERVERS_KEY];
  return Array.isArray(listed) && listed.includes(serverKey);
};

export const clientServerListedDisabled = (
  parsed: ClientConfigurationDocument,
  serverKey: string,
): boolean =>
  parsed.claudeDisabledServers?.includes(serverKey) === true ||
  (parsed.dialect === "grok" &&
    grokServerListedDisabled(parsed.document, serverKey)) ||
  (parsed.dialect === "omp" &&
    ompServerListedDisabled(parsed.document, serverKey));

export const claudeCodeProjectReenableGuidance = (
  parsed: ClientConfigurationDocument,
): string | undefined =>
  parsed.dialect === "claude_code" &&
  clientServerListedDisabled(parsed, PRODUCT_IDENTITY.mcpServerKey)
    ? "REA is disabled in this Claude Code project. Open the project in Claude Code and use /mcp to re-enable REA."
    : undefined;

const JSON_COMMA = 5 satisfies SyntaxKind;

const nextJsoncToken = (
  text: string,
  offset: number,
): { readonly kind: SyntaxKind; readonly offset: number } => {
  const scanner = createScanner(text, true);
  scanner.setPosition(offset);
  const kind = scanner.scan();
  return { kind, offset: scanner.getTokenOffset() };
};

const isJsonMember = (property: Node, key: string): boolean =>
  property.children?.length === 2 && property.children[0]?.value === key;

const effectiveJsonProperty = (object: Node, key: string): Node | undefined =>
  object.children?.findLast((property) => isJsonMember(property, key));

const effectiveJsonObject = (
  root: Node | undefined,
  path: readonly string[],
): Node | undefined => {
  let node = root;
  for (const key of path) {
    if (node?.type !== "object") return undefined;
    node = effectiveJsonProperty(node, key)?.children?.[1];
  }
  return node?.type === "object" ? node : undefined;
};

export interface ShadowedClientServers {
  readonly servers: readonly unknown[];
  readonly legacyServers: readonly unknown[];
}

const NO_SHADOWED_SERVERS: ShadowedClientServers = Object.freeze({
  servers: [],
  legacyServers: [],
});

const JSON_STRING = 10 satisfies SyntaxKind;
const JSON_EOF = 17 satisfies SyntaxKind;

const hasRepeatedJsonString = (text: string, name: string): boolean => {
  const scanner = createScanner(text, true);
  let matches = 0;
  for (let token = scanner.scan(); token !== JSON_EOF; token = scanner.scan()) {
    if (token === JSON_STRING && scanner.getTokenValue() === name) {
      matches += 1;
      if (matches === 2) return true;
    }
  }
  return false;
};

const shadowedJsonMembers = (
  object: Node | undefined,
  name: string,
): readonly unknown[] =>
  (object?.children ?? [])
    .filter((property) => isJsonMember(property, name))
    .slice(0, -1)
    .map((property): unknown => {
      const value = property.children?.[1];
      return value === undefined ? undefined : getNodeValue(value);
    });

export const shadowedClientServers = (
  text: string,
  parsed: ClientConfigurationDocument,
  name: string,
): ShadowedClientServers => {
  if (parsed.dialect === "vibe")
    return {
      servers: parsed.duplicateServers?.[name] ?? [],
      legacyServers: [],
    };
  if (
    parsed.dialect === "toml" ||
    parsed.dialect === "grok" ||
    parsed.dialect === "hermes" ||
    parsed.dialect === "dsh" ||
    !hasRepeatedJsonString(text, name)
  )
    return NO_SHADOWED_SERVERS;
  const root = parseTree(text, [], { allowTrailingComma: true });
  const legacyPath = legacyClientServerPath(parsed, name);
  return {
    servers: shadowedJsonMembers(
      effectiveJsonObject(root, parsed.serversPath),
      name,
    ),
    legacyServers:
      legacyPath !== undefined
        ? shadowedJsonMembers(
            effectiveJsonObject(root, legacyPath.slice(0, -1)),
            name,
          )
        : [],
  };
};

const applyFormattedJsonEdit = (text: string, edit: Edit): string => {
  const edited = applyEdits(text, [edit]);
  let begin = edit.offset;
  let end = edit.offset + edit.content.length;
  if (edit.length === 0) {
    while (begin > 0 && !"\r\n".includes(edited.charAt(begin - 1))) begin -= 1;
    while (end < edited.length && !"\r\n".includes(edited.charAt(end)))
      end += 1;
  }
  return applyEdits(
    edited,
    formatJson(
      edited,
      { offset: begin, length: end - begin },
      { insertSpaces: true, tabSize: 2, eol: "\n", keepLines: false },
    ),
  );
};

const jsonChildRemovalEdits = (
  text: string,
  object: Node,
  properties: readonly Node[],
): Edit[] => {
  const siblings = object.children ?? [];
  const removed = new Set(properties);
  const anyKept = siblings.some((member) => !removed.has(member));
  const separators = siblings.map((member) =>
    nextJsoncToken(text, member.offset + member.length),
  );
  const whitespaceOnly = (from: number, to: number): boolean =>
    /^[\t\n\r ]*$/u.test(text.slice(from, to));
  const edits: Edit[] = [];
  let earlierKept = false;
  for (const [index, member] of siblings.entries()) {
    const separator = separators[index]!;
    const next = siblings[index + 1];
    if (separator.kind !== JSON_COMMA && next !== undefined)
      throw new TypeError("JSON property separator was not found");
    if (removed.has(member)) {
      const gapStart =
        index === 0 ? object.offset + 1 : separators[index - 1]!.offset + 1;
      const memberEnd = member.offset + member.length;
      const start = whitespaceOnly(gapStart, member.offset)
        ? gapStart
        : member.offset;
      const closing =
        separator.kind === JSON_COMMA && next === undefined
          ? nextJsoncToken(text, separator.offset + 1).offset
          : separator.offset;
      const end =
        !anyKept &&
        next === undefined &&
        whitespaceOnly(memberEnd, separator.offset) &&
        whitespaceOnly(
          separator.kind === JSON_COMMA ? separator.offset + 1 : closing,
          closing,
        )
          ? closing
          : memberEnd;
      edits.push({ offset: start, length: end - start, content: "" });
      if (end > separator.offset) continue;
    } else earlierKept = true;
    const keepSeparator =
      next === undefined ? anyKept : earlierKept && !removed.has(next);
    if (separator.kind === JSON_COMMA && !keepSeparator)
      edits.push({ offset: separator.offset, length: 1, content: "" });
  }
  return edits;
};

const deleteJsonMembers = (
  text: string,
  object: Node,
  properties: readonly Node[],
): string =>
  applyJsonValueEdits(text, jsonChildRemovalEdits(text, object, properties));

const jsonValueEdits = (text: string, node: Node, value: unknown): Edit[] => {
  if (node.type === "object") {
    const record = clientConfigurationRecordSchema.safeParse(value);
    if (record.success) {
      const members = node.children ?? [];
      const effective = new Map<string, Node>();
      const removed: Node[] = [];
      for (const member of members) {
        const key: unknown = member.children?.[0]?.value;
        if (typeof key !== "string") continue;
        if (
          !Object.hasOwn(record.data, key) ||
          record.data[key] === undefined
        ) {
          removed.push(member);
          continue;
        }
        const child = member.children?.[1];
        if (child !== undefined) effective.set(key, child);
      }
      const edits = jsonChildRemovalEdits(text, node, removed);
      const added: string[] = [];
      for (const [key, next] of Object.entries(record.data)) {
        if (next === undefined) continue;
        const child = effective.get(key);
        if (child === undefined)
          added.push(`${JSON.stringify(key)}:${JSON.stringify(next)}`);
        else appendAll(edits, jsonValueEdits(text, child, next));
      }
      if (added.length > 0)
        edits.push({
          offset: node.offset + 1,
          length: 0,
          content:
            added.join(",") + (removed.length < members.length ? "," : ""),
        });
      return edits;
    }
  }
  if (node.type === "array" && Array.isArray(value)) {
    const children = node.children ?? [];
    const edits = jsonChildRemovalEdits(
      text,
      node,
      children.slice(value.length),
    );
    for (const [index, child] of children.slice(0, value.length).entries())
      appendAll(edits, jsonValueEdits(text, child, value[index] ?? null));
    if (value.length > children.length) {
      const previous = children.at(-1);
      edits.push({
        offset:
          previous === undefined
            ? node.offset + 1
            : previous.offset + previous.length,
        length: 0,
        content:
          (previous === undefined ? "" : ",") +
          value
            .slice(children.length)
            .map((entry) => JSON.stringify(entry ?? null))
            .join(","),
      });
    }
    return edits;
  }
  return Object.is(node.value, value)
    ? []
    : [
        {
          offset: node.offset,
          length: node.length,
          content: JSON.stringify(value),
        },
      ];
};

// jsonc-parser applies edits backwards and rebuilds the string after each
// replacement. Emit untouched spans once, retaining its stable insertion order.
const applyJsonValueEdits = (
  text: string,
  edits: Edit[],
  within?: Node,
): string => {
  if (within === undefined && edits.length < 2) return applyEdits(text, edits);
  edits.sort((a, b) => a.offset - b.offset || a.length - b.length);
  const parts: string[] = [];
  let cursor = within?.offset ?? 0;
  const end =
    within === undefined ? text.length : within.offset + within.length;
  for (const { offset, length, content } of edits) {
    if (offset < cursor || offset + length > end)
      throw new Error("Overlapping edit");
    parts.push(text.slice(cursor, offset), content);
    cursor = offset + length;
  }
  parts.push(text.slice(cursor, end));
  return parts.join("");
};

const JSON_CLOSE_BRACE = 2 satisfies SyntaxKind;
const JSON_CLOSE_BRACKET = 4 satisfies SyntaxKind;
const JSON_LINE_COMMENT = 12 satisfies SyntaxKind;
const JSON_BLOCK_COMMENT = 13 satisfies SyntaxKind;
const JSON_LINE_BREAK = 14 satisfies SyntaxKind;
const JSON_WHITESPACE = 15 satisfies SyntaxKind;

const hasNoClientSettings = (
  text: string,
  reader: ClientConfigurationReader,
): boolean =>
  ((reader.syntax === "yaml" ||
    (reader.syntax === "json" && reader.emptyFile === "no-settings")) &&
    isEmptyClientConfigurationText(text)) ||
  isCommentOnlyJsonc(text, reader);

const isCommentOnlyJsonc = (
  text: string,
  reader: ClientConfigurationReader,
): boolean => {
  if (
    reader.syntax !== "json" ||
    reader.native !== "jsonc" ||
    reader.emptyFile !== "no-settings"
  )
    return false;
  const scanner = createScanner(text, false);
  if (text.startsWith("\uFEFF")) scanner.setPosition(1);
  for (let token = scanner.scan(); token !== JSON_EOF; token = scanner.scan()) {
    if (
      scanner.getTokenError() !== 0 ||
      (token !== JSON_LINE_COMMENT &&
        token !== JSON_BLOCK_COMMENT &&
        token !== JSON_LINE_BREAK &&
        token !== JSON_WHITESPACE)
    )
      return false;
  }
  return true;
};

const strictJsonSyntax = (source: string): string => {
  const text = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const scanner = createScanner(text, false);
  const edits: Edit[] = [];
  for (let token = scanner.scan(); token !== JSON_EOF; token = scanner.scan()) {
    const offset = scanner.getTokenOffset();
    if (token === JSON_LINE_COMMENT || token === JSON_BLOCK_COMMENT)
      edits.push({ offset, length: scanner.getTokenLength(), content: " " });
    else if (token === JSON_COMMA) {
      const next = nextJsoncToken(text, offset + 1);
      if (next.kind === JSON_CLOSE_BRACE || next.kind === JSON_CLOSE_BRACKET)
        edits.push({ offset, length: 1, content: "" });
    }
  }
  return applyJsonValueEdits(text, edits);
};

export interface ClientConfigurationShadowedMember {
  readonly kind: "shadowed_member";
  readonly path: readonly string[];
}

const appendJsonMembers = (
  text: string,
  object: Node,
  content: string,
): string => {
  const previous = object.children?.at(-1);
  return applyFormattedJsonEdit(
    text,
    previous === undefined
      ? { offset: object.offset + 1, length: 0, content }
      : {
          offset: previous.offset + previous.length,
          length: 0,
          content: `,${content}`,
        },
  );
};

const jsonMemberMigrationSource = (
  format: ClientConfigurationFormat,
  path: readonly string[],
): string[] | undefined => {
  const name = PRODUCT_IDENTITY.mcpServerKey;
  if (path.at(-1) !== name) return undefined;
  if (
    format === "opencode" &&
    path.length === 3 &&
    path[0] === clientConfigurationServersKey(format) &&
    path[1] === "servers"
  )
    return [path[0], name];
  if (
    format === "copilot_cli_project" &&
    path.length === 2 &&
    path[0] === clientConfigurationServersKey(format)
  )
    return [name];
  return undefined;
};

const jsonMemberEditOptions = (
  format: ClientConfigurationFormat,
  path: readonly string[],
  options: ClientConfigurationEditOptions,
) => ({
  removeShadowedMembers:
    options.removeShadowedMembersAt?.some(
      (allowed) =>
        allowed.length === path.length &&
        allowed.every((key, index) => key === path[index]),
    ) ?? false,
  migrationSource: jsonMemberMigrationSource(format, path),
});

const editJsonMember = (
  text: string,
  path: readonly string[],
  value: unknown,
  {
    removeShadowedMembers,
    migrationSource,
  }: ReturnType<typeof jsonMemberEditOptions>,
): Result<string, ClientConfigurationShadowedMember> => {
  const root = parseTree(text, [], { allowTrailingComma: true });
  let object = root;
  for (const [index, key] of path.entries()) {
    if (object?.type !== "object")
      throw new TypeError("JSON edit parent is not an object");
    const property = effectiveJsonProperty(object, key);
    const member = property?.children?.[1];
    if (property === undefined || member === undefined) {
      if (value === undefined) return ok(text);
      const source =
        migrationSource === undefined
          ? undefined
          : effectiveJsonObject(root, migrationSource);
      const nested = path
        .slice(index + 1)
        .reduceRight(
          (child, name) => `{${JSON.stringify(name)}:${child}}`,
          source === undefined
            ? JSON.stringify(value)
            : applyJsonValueEdits(
                text,
                jsonValueEdits(text, source, value),
                source,
              ),
        );
      const content = `${JSON.stringify(key)}: ${nested}`;
      return ok(appendJsonMembers(text, object, content));
    }
    if (index < path.length - 1) {
      object = member;
      continue;
    }
    if (value !== undefined)
      return ok(applyJsonValueEdits(text, jsonValueEdits(text, member, value)));
    if (
      object.children?.some(
        (sibling) => sibling !== property && isJsonMember(sibling, key),
      )
    )
      return removeShadowedMembers
        ? ok(
            deleteJsonMembers(
              text,
              object,
              (object.children ?? []).filter((sibling) =>
                isJsonMember(sibling, key),
              ),
            ),
          )
        : err({ kind: "shadowed_member", path });
    return ok(deleteJsonMembers(text, object, [property]));
  }
  throw new TypeError("JSON edit path is empty");
};

const copyJsonValue = (text: string, node: Node): string => {
  if (node.type === "object") return `{${copyJsonMembers(text, node)}}`;
  if (node.type === "array")
    return `[${(node.children ?? []).map((item) => copyJsonValue(text, item)).join(",")}]`;
  return text.slice(node.offset, node.offset + node.length);
};

const copyJsonMembers = (text: string, object: Node): string => {
  const effective = new Map<string, Node>();
  for (const member of object.children ?? []) {
    const name: unknown = member.children?.[0]?.value;
    const value = member.children?.[1];
    if (typeof name !== "string" || value === undefined)
      throw new TypeError("Invalid JSON configuration member");
    effective.set(name, value);
  }
  return Array.from(
    effective,
    ([name, value]) => `${JSON.stringify(name)}:${copyJsonValue(text, value)}`,
  ).join(",");
};

const migrateZcodeServers = (
  original: string | undefined,
  fallback: string,
): string => {
  const source = effectiveJsonObject(parseTree(fallback), [zcodeFallbackKey]);
  if (source === undefined) throw new TypeError("Missing ZCode fallback table");
  const native =
    original === undefined || isEmptyClientConfigurationText(original)
      ? "{}\n"
      : original;
  const root = parseTree(native);
  if (root?.type !== "object") throw new TypeError("Invalid ZCode document");
  const [outerKey, tableKey] = zcodeServersPath;
  const mcp = effectiveJsonObject(root, [outerKey]);
  const table = effectiveJsonObject(mcp, [tableKey]);
  if (table?.children?.length)
    throw new TypeError("ZCode server table is not empty");
  const content = copyJsonMembers(fallback, source);
  if (table !== undefined) return appendJsonMembers(native, table, content);
  const servers = `"${tableKey}":{${content}}`;
  return mcp === undefined
    ? appendJsonMembers(native, root, `"${outerKey}":{${servers}}`)
    : appendJsonMembers(native, mcp, servers);
};

export interface ClientConfigurationEditOptions {
  readonly removeShadowedMembersAt?: readonly (readonly string[])[];
  readonly zcodeFallbackSource?: string;
}

const editClientDocument = (
  document: Record<string, unknown>,
  format: ClientConfigurationFormat | undefined,
  originalText?: string,
  editedPaths?: readonly (readonly string[])[],
  options: ClientConfigurationEditOptions = {},
): Result<string, ClientConfigurationShadowedMember> => {
  if (format === undefined || format === "unsupported")
    throw new TypeError("client does not have a supported MCP config format");
  if (format === "toml")
    return ok(serializeCodexConfiguration(document, originalText));
  if (format === "grok")
    return ok(serializeGrokConfiguration(document, originalText, editedPaths));
  if (format === "vibe")
    return ok(serializeVibeConfiguration(document, originalText));
  if (format === "hermes")
    return ok(serializeHermesConfiguration(document, originalText));
  if (format === "goose") {
    if (originalText === undefined || editedPaths === undefined)
      return ok(stringifyGooseConfigurationYaml(document));
    let text = originalText;
    for (const path of editedPaths)
      text = editGooseConfigurationYaml(text, path, valueAt(document, path));
    return ok(text);
  }
  if (format === "dsh") return ok(serializeDshDocument(document));
  let text =
    format === "zcode" && options.zcodeFallbackSource !== undefined
      ? migrateZcodeServers(originalText, options.zcodeFallbackSource)
      : originalText;
  if (text === undefined || isEmptyClientConfigurationText(text))
    return ok(`${JSON.stringify(document, null, 2)}\n`);
  const reader = clientConfigurationReader(format);
  if (isCommentOnlyJsonc(text, reader)) {
    const eol = text.match(/\r\n|\r|\n/)?.[0] ?? "\n";
    const prefix = /[\r\n]$/.test(text) ? text : text + eol;
    return ok(
      prefix + JSON.stringify(document, null, 2).replaceAll("\n", eol) + eol,
    );
  }
  if (editedPaths === undefined) {
    const root = parseTree(text, [], { allowTrailingComma: true });
    if (root === undefined) throw new TypeError("JSON document is missing");
    text = applyJsonValueEdits(text, jsonValueEdits(text, root, document));
  }
  for (const path of editedPaths ?? []) {
    const edited = editJsonMember(
      text,
      path,
      valueAt(document, path),
      jsonMemberEditOptions(format, path, options),
    );
    if (!edited.ok) return edited;
    text = edited.value;
  }
  return ok(
    reader.syntax === "json" && reader.repairsJsonc === true
      ? strictJsonSyntax(text)
      : text,
  );
};

export type ClientConfigurationEditFailure =
  | ClientConfigurationShadowedMember
  | NativeDocumentFailure
  | { readonly kind: "serialize"; readonly cause: unknown };

export const serializeClientConfiguration = (
  ...args: Parameters<typeof editClientDocument>
): Result<string, ClientConfigurationEditFailure> => {
  try {
    return editClientDocument(...args);
  } catch (cause: unknown) {
    return isNativeDocumentError(cause)
      ? err({ kind: "document", detail: cause.message, cause })
      : err({ kind: "serialize", cause });
  }
};

export const clientServerPath = (
  parsed: ClientConfigurationDocument,
  name: string,
): string[] => [...parsed.serversPath, name];

export const legacyClientServer = (
  parsed: ClientConfigurationDocument,
  name: string,
): { path: string[]; value: unknown } | undefined => {
  if (
    parsed.dialect === "copilot_cli_project" &&
    Object.hasOwn(parsed.document, "mcpServers") &&
    Object.hasOwn(parsed.document, name)
  )
    return { path: [name], value: parsed.document[name] };
  return parsed.legacyServersKey !== undefined &&
    Object.hasOwn(parsed.legacyServers, name)
    ? {
        path: [parsed.legacyServersKey, name],
        value: parsed.legacyServers[name],
      }
    : undefined;
};

export const legacyClientServerPath = (
  parsed: ClientConfigurationDocument,
  name: string,
): string[] | undefined => legacyClientServer(parsed, name)?.path;

const serializeHermesConfiguration = (
  document: Record<string, unknown>,
  originalText: string | undefined,
): string => {
  if (
    originalText === undefined ||
    isEmptyClientConfigurationText(originalText)
  )
    return stringifyHermesConfigurationYaml(document);
  const serversKey = clientConfigurationServersKey("hermes");
  const servers = document[serversKey];
  const entry =
    typeof servers === "object" && servers !== null
      ? (servers as Record<string, unknown>)[PRODUCT_IDENTITY.mcpServerKey]
      : undefined;
  return editHermesConfigurationYaml(
    originalText,
    [serversKey, PRODUCT_IDENTITY.mcpServerKey],
    entry,
  );
};

export const clientRegistrationLauncherEntry = (
  format: ClientRegistrationDialect,
  command: readonly string[],
): Record<string, unknown> => {
  const [executable = "rea", ...args] = command;
  switch (format) {
    case "opencode":
    case "opencode_v2":
    case "fx":
    case "kilo":
      return { type: "local", command: [...command] };
    case "goose":
      return { type: "stdio", cmd: executable, args };
    case "muse":
      return { type: "stdio", command: executable, args };
    case "vscode":
    case "omp":
    case "pi":
    case "copilot_cli":
    case "copilot_cli_project":
      return { type: "stdio", command: executable, args };
    case "commandcode":
      return { transport: "stdio", command: executable, args };
    case "vibe":
      return {
        name: PRODUCT_IDENTITY.mcpServerKey,
        transport: "stdio",
        command: executable,
        args,
      };
    default:
      return { command: executable, args };
  }
};

export const clientRegistrationEntry = (
  format: ClientRegistrationDialect,
  command: readonly string[],
  environment: Readonly<Record<string, string>>,
): Record<string, unknown> => {
  if (format === "dsh") return dshClientRegistrationEntry(command, environment);
  const defaults =
    format === "opencode_v2"
      ? { disabled: false }
      : format === "copilot_cli"
        ? { tools: ["*"] }
        : format === "goose"
          ? {
              name: PRODUCT_IDENTITY.mcpServerKey,
              description: "",
              envs: {},
              enabled: true,
            }
          : ["opencode", "commandcode", "hermes", "fx", "kilo"].includes(format)
            ? { enabled: true }
            : {};
  const environmentKey = clientConfigurationEnvironmentKey(format);
  return {
    ...clientRegistrationLauncherEntry(format, command),
    ...defaults,
    ...(Object.keys(environment).length === 0
      ? {}
      : { [environmentKey]: { ...environment } }),
  };
};

export const parseGeminiMcpPolicy = (parsed: ClientConfigurationDocument) =>
  z
    .object({
      allowed: z.array(z.string()).optional(),
      excluded: z.array(z.string()).optional(),
    })
    .passthrough()
    .parse(parsed.document.mcp ?? {});

const normalizeGeminiServerName = (name: string): string =>
  name.toLowerCase().trim();

export const geminiServerPolicyBlock = (
  policies: readonly ReturnType<typeof parseGeminiMcpPolicy>[],
  serverKey: string,
): string | undefined => {
  const key = normalizeGeminiServerName(serverKey);
  if (
    policies.some(({ excluded }) =>
      excluded?.some((name) => normalizeGeminiServerName(name) === key),
    )
  )
    return `Gemini mcp.excluded blocks ${serverKey}. Review the selected settings policies before rerunning setup.`;
  const allowlists = policies.flatMap(({ allowed }) =>
    allowed === undefined ? [] : [allowed],
  );
  const allowed = allowlists.reduce<string[] | undefined>(
    (previous, current) => {
      if (previous === undefined) return current;
      const normalized = new Set(current.map(normalizeGeminiServerName));
      return previous.filter((name) =>
        normalized.has(normalizeGeminiServerName(name)),
      );
    },
    undefined,
  );
  if (
    allowed !== undefined &&
    allowed.length > 0 &&
    !allowed.some((name) => normalizeGeminiServerName(name) === key)
  )
    return `Gemini mcp.allowed does not include ${serverKey}. Review the selected settings policies before rerunning setup.`;
  return undefined;
};
