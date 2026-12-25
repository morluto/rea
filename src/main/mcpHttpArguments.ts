import { formatCommandHelp } from "../cli/help.js";
import type { McpHttpCommand } from "../cliBuiltinArguments.js";
import { z } from "zod";
import type { HttpHostname } from "../domain/httpHostname.js";

import {
  MCP_ALLOWED_HOSTS_FLAG_CONSTRAINT,
  MCP_HTTP_PORT_CONSTRAINT,
  mcpAllowedHostsTextSchema,
  mcpHttpListenerPortSchema,
  mcpHttpHostSchema,
  mcpHttpPortSchema,
} from "../config/mcpHttpEndpoint.js";

const MCP_HTTP_OPTIONS = z.object({
  http: z
    .boolean()
    .describe("Serve the MCP catalog over streamable HTTP at /mcp, not stdio"),
  host: mcpHttpHostSchema
    .optional()
    .describe("Listener address; default MCP_HOST, else 127.0.0.1"),
  port: mcpHttpListenerPortSchema
    .optional()
    .describe("Listener port; default MCP_PORT, else 0 for an ephemeral port"),
  allowedHosts: z
    .array(z.string())
    .optional()
    .describe(
      "Host/Origin names a non-loopback bind may serve; repeat or separate names with commas; default MCP_ALLOWED_HOSTS, else the bind is refused",
    ),
  help: z.boolean().optional().describe("Show help"),
});

const MCP_HTTP_ALIAS = { help: "h" } as const;
const MCP_HTTP_COMMAND = "rea mcp --http";
const MCP_HTTP_DESCRIPTION =
  "Serve the MCP server over streamable HTTP for one local client";

export const renderMcpHttpHelp = (): string =>
  formatCommandHelp(MCP_HTTP_COMMAND, {
    description: MCP_HTTP_DESCRIPTION,
    options: MCP_HTTP_OPTIONS,
    alias: MCP_HTTP_ALIAS,
    hint: "This entry accepts only the options above. The bound URL is logged as one JSON line on stderr.",
  });

export type McpHttpArguments =
  | {
      readonly ok: true;
      readonly host?: string;
      readonly port?: number;
      readonly allowedHosts?: readonly HttpHostname[];
    }
  | { readonly ok: false; readonly help: true }
  | { readonly ok: false; readonly help: false; readonly message: string };

const invalid = (message: string): McpHttpArguments => ({
  ok: false,
  help: false,
  message,
});

export const validateMcpHttpCommand = (
  command: McpHttpCommand,
): McpHttpArguments => {
  if (command.kind === "help") return { ok: false, help: true };
  if (command.kind === "invalid") return invalid(command.message);
  const host = MCP_HTTP_OPTIONS.shape.host.safeParse(command.host);
  if (!host.success)
    return invalid("--host must be a non-empty host name or IP address");
  const portText = command.port;
  const port =
    portText === undefined ? undefined : mcpHttpPortSchema.safeParse(portText);
  if (port !== undefined && !port.success)
    return invalid(`Invalid --port: ${MCP_HTTP_PORT_CONSTRAINT}`);
  const allowedHostsText =
    command.allowedHosts.length === 0
      ? undefined
      : command.allowedHosts.join(",");
  const allowedHosts =
    allowedHostsText === undefined
      ? undefined
      : mcpAllowedHostsTextSchema.safeParse(allowedHostsText);
  if (allowedHosts !== undefined && !allowedHosts.success)
    return invalid(
      `Invalid --allowed-hosts: ${MCP_ALLOWED_HOSTS_FLAG_CONSTRAINT}`,
    );
  return {
    ok: true,
    ...(host.data === undefined ? {} : { host: host.data }),
    ...(port === undefined ? {} : { port: port.data }),
    ...(allowedHosts === undefined ? {} : { allowedHosts: allowedHosts.data }),
  };
};
