import { z } from "zod";
import { processArgumentSchema } from "../domain/process/processArgument.js";

export const MCP_REGISTRATION_CLIENTS = {
  antigravity: "antigravity",
  cline: "cline_vscode",
  "cline-cli": "cline",
  "claude-code": "claude_code",
  "claude-desktop": "claude_desktop",
  codex: "codex",
  cursor: "cursor",
  "factory-droid": "droid",
  fx: "fx",
  "gemini-cli": "gemini_cli",
  goose: "goose",
  "github-copilot-cli": "copilot_cli",
  "grok-build": "grok_build",
  hermes: "hermes",
  junie: "junie",
  "kilo-code": "kilo",
  "kimi-code": "kimi",
  "kiro-cli": "kiro",
  mastracode: "mastracode",
  "muse-code": "muse",
  mcporter: "mcporter",
  opencode: "opencode",
  pi: "pi",
  vscode: "vscode",
  windsurf: "windsurf",
  zed: "zed",
  amp: "amp",
} as const;

export type McpRegistrationClientId = keyof typeof MCP_REGISTRATION_CLIENTS;

export const MCP_REGISTRATION_CLIENT_ALIASES: Readonly<
  Partial<Record<McpRegistrationClientId, readonly string[]>>
> = {
  cline: ["cline-vscode"],
  "factory-droid": ["droid", "factory"],
  "gemini-cli": ["gemini"],
  "github-copilot-cli": ["github-copilot"],
  "grok-build": ["grok"],
  hermes: ["hermes-agent"],
  "kilo-code": ["kilo", "kilocode"],
  "kimi-code": ["kimi"],
  "kiro-cli": ["kiro"],
  mastracode: ["mastra"],
  "muse-code": ["muse-code"],
  pi: ["pi-agent"],
  vscode: ["vscode_local"],
  windsurf: ["codeium", "cascade"],
};

export const isMcpRegistrationClientId = (
  value: string,
): value is McpRegistrationClientId =>
  Object.hasOwn(MCP_REGISTRATION_CLIENTS, value);

export const resolveMcpRegistrationClientId = (
  input: string,
): McpRegistrationClientId | undefined => {
  const lower = input.toLowerCase();
  if (isMcpRegistrationClientId(lower)) return lower;
  return Object.keys(MCP_REGISTRATION_CLIENTS)
    .filter(isMcpRegistrationClientId)
    .find((id) => (MCP_REGISTRATION_CLIENT_ALIASES[id] ?? []).includes(lower));
};

export const MCP_REGISTRATION_AGENT_VALUES: readonly string[] = [
  ...new Set([
    ...Object.keys(MCP_REGISTRATION_CLIENTS),
    ...Object.values(MCP_REGISTRATION_CLIENT_ALIASES).flat(),
  ]),
];

export const mcpRegistrationAgentSchema = z.preprocess(
  (value) =>
    typeof value === "string"
      ? (resolveMcpRegistrationClientId(value) ?? value)
      : value,
  z.enum([...MCP_REGISTRATION_AGENT_VALUES], {
    error: (issue) =>
      typeof issue.input === "string"
        ? `Unknown MCP client '${issue.input}'. Supported --agent values: ${Object.keys(MCP_REGISTRATION_CLIENTS).join(", ")}.`
        : undefined,
  }),
);

export const mcpRegistrationOptionsSchema = z.object({
  agent: z
    .array(mcpRegistrationAgentSchema)
    .optional()
    .describe(
      "Select client IDs or documented aliases; repeat --agent to select more than one.",
    ),
  command: processArgumentSchema
    .min(1)
    .optional()
    .describe(
      "Stdio launcher text: space-separated words, single/double quote fragments, literal backslashes. Empty quoted arguments are preserved; NUL is rejected. HTTP(S) URL sources are unsupported; configure remote transports in client settings.",
    ),
  noGlobal: z
    .boolean()
    .optional()
    .describe(
      "Write only project-scoped client settings; reject selections requiring global writes.",
    ),
});
const permissionsSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("verified_posix_modes"),
    directoryMode: z.literal(0o700),
    fileMode: z.literal(0o600),
  }),
  z.object({
    kind: z.literal("requested_windows_modes"),
    requestedDirectoryMode: z.literal(0o700),
    requestedFileMode: z.literal(0o600),
    aclVerification: z.literal("unavailable"),
  }),
]);
const labels = {
  client: z.string(),
  config_path: z.string(),
  scope: z.enum(["global", "project"]),
  permissions: permissionsSchema.optional(),
};
const clientOutcomeSchema = z.discriminatedUnion("status", [
  z.object({
    ...labels,
    status: z.literal("configured"),
    backup_path: z.string().optional(),
  }),
  z.object({ ...labels, status: z.literal("unchanged") }),
  z.object({
    ...labels,
    status: z.literal("failed"),
    error: z.looseObject({
      code: z.string(),
      message: z.string(),
      reason: z.string(),
    }),
  }),
  z.object({ ...labels, status: z.literal("not_started") }),
]);
export const mcpRegistrationReportSchema = z.object({
  name: z.literal("rea"),
  command: z.string().min(1),
  args: z.array(z.string()),
  ok: z.boolean(),
  clients: z.array(clientOutcomeSchema),
});
export type McpRegistrationReport = z.infer<typeof mcpRegistrationReportSchema>;
