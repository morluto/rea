import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { completeEvidenceClient } from "./complete-evidence.mjs";

/** Create the browser verifier's complete-Evidence client. Connection stays with the caller. */
export const browserVerifierMcpClient = (name) =>
  completeEvidenceClient(new Client({ name, version: "1" }));

/** Create the CLI transport with caller-selected environment and piped stderr. */
export const browserVerifierMcpTransport = (entrypoint, env) =>
  new StdioClientTransport({
    command: process.execPath,
    args: [entrypoint, "mcp"],
    env,
    stderr: "pipe",
  });
