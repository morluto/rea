import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { completeEvidenceClient } from "./complete-evidence.mjs";

export const browserVerifierMcpClient = (name) =>
  completeEvidenceClient(new Client({ name, version: "1" }));

export const browserVerifierMcpTransport = (entrypoint, env) =>
  new StdioClientTransport({
    command: process.execPath,
    args: [entrypoint, "mcp"],
    env,
    stderr: "pipe",
  });
