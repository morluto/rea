import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { completeEvidenceClient } from "./complete-evidence.mjs";

/** Set up a verifier connection and retain only the trailing child diagnostics. */
export function createGhidraVerifierMcpSession(entrypoint, env, name) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entrypoint, "mcp"],
    env,
    stderr: "pipe",
  });
  const client = completeEvidenceClient(new Client({ name, version: "1" }));
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-65536);
  });
  return { client, transport, readStderr: () => stderr };
}

/** Bind verifier calls to the SDK client and the selected request budget. */
export function createGhidraVerifierMcpOperations(client, requestOptions) {
  const callTool = (request) => client.callTool(request, requestOptions);
  return {
    connect: (transport) => client.connect(transport, requestOptions),
    callTool,
    decodedCall:
      (decode, beforeCall) =>
      async (name, args = {}) => {
        beforeCall?.();
        return decode(await callTool({ name, arguments: args }), name);
      },
  };
}
