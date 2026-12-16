import { PRODUCT_IDENTITY } from "../identity.js";
import type { SetupClient } from "./SupportedClients.js";

export type ClientConfigurationFormat =
  | NonNullable<SetupClient["format"]>
  | "copilot_cli_project";

/** OpenCode can read legacy rows beside its native V2 server table. */
export type ClientRegistrationDialect =
  | ClientConfigurationFormat
  | "opencode_v2";

interface ClientConfigurationDialect {
  readonly environmentKey: "env" | "environment" | "envs";
  readonly launcher:
    | "command"
    | "local-array"
    | "stdio-cmd"
    | "stdio-command"
    | "transport-command"
    | "named-transport-command";
  /** A higher layer replaces the whole server row rather than merging fields. */
  readonly replacesRows: boolean;
  /** Each publication owns its mutable defaults, including nested values. */
  readonly setupDefaults: () => Record<string, unknown>;
}

const COMMAND: ClientConfigurationDialect = {
  environmentKey: "env",
  launcher: "command",
  replacesRows: false,
  setupDefaults: () => ({}),
};
const STDIO: ClientConfigurationDialect = {
  ...COMMAND,
  launcher: "stdio-command",
};
const LOCAL: ClientConfigurationDialect = {
  ...COMMAND,
  environmentKey: "environment",
  launcher: "local-array",
  setupDefaults: () => ({ enabled: true }),
};

/** Entry-shape decisions shared by publication, ownership, refresh and removal. */
const CLIENT_CONFIGURATION_DIALECTS = {
  json: COMMAND,
  claude_code: COMMAND,
  toml: COMMAND,
  vscode: STDIO,
  copilot_cli: { ...STDIO, setupDefaults: () => ({ tools: ["*"] }) },
  copilot_cli_project: STDIO,
  opencode: LOCAL,
  opencode_v2: {
    ...LOCAL,
    replacesRows: true,
    setupDefaults: () => ({ disabled: false }),
  },
  commandcode: {
    ...COMMAND,
    launcher: "transport-command",
    setupDefaults: () => ({ enabled: true }),
  },
  grok: COMMAND,
  omp: STDIO,
  pi: STDIO,
  kimi: COMMAND,
  lm_studio: COMMAND,
  mastracode: { ...COMMAND, replacesRows: true },
  hermes: { ...COMMAND, setupDefaults: () => ({ enabled: true }) },
  zcode_fallback: COMMAND,
  zcode: COMMAND,
  dsh: COMMAND,
  zed: COMMAND,
  amp: COMMAND,
  fx: LOCAL,
  goose: {
    ...COMMAND,
    environmentKey: "envs",
    launcher: "stdio-cmd",
    setupDefaults: () => ({
      name: PRODUCT_IDENTITY.mcpServerKey,
      description: "",
      envs: {},
      enabled: true,
    }),
  },
  kilo: LOCAL,
  vibe: { ...COMMAND, launcher: "named-transport-command" },
  unsupported: COMMAND,
} satisfies Record<ClientRegistrationDialect, ClientConfigurationDialect>;

export const clientConfigurationDialect = (
  dialect: ClientRegistrationDialect,
): ClientConfigurationDialect => CLIENT_CONFIGURATION_DIALECTS[dialect];

/** The native server entry's environment member for this configuration dialect. */
export const clientConfigurationEnvironmentKey = (
  dialect: ClientRegistrationDialect,
): ClientConfigurationDialect["environmentKey"] =>
  clientConfigurationDialect(dialect).environmentKey;

/** An unresolved document does not establish whole-row replacement. */
export const clientServerRowsReplace = (
  dialect: ClientRegistrationDialect | undefined,
): boolean =>
  dialect !== undefined && clientConfigurationDialect(dialect).replacesRows;
