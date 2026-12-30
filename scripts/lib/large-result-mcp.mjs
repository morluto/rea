import { withVerifierMcpClient } from "./verifier-mcp-owner.mjs";

export const withLargeResultMcp = (
  { commands, entrypoint, environment, maxBufferSize },
  useClient,
) =>
  withVerifierMcpClient(
    {
      commands,
      name: "large-result-verifier",
      command: process.execPath,
      args: [entrypoint, "mcp"],
      env: {
        ...environment,
        REA_MCP_MAX_RESPONSE_BYTES: String(maxBufferSize),
      },
      maxFrameBytes: maxBufferSize,
      onStderr: (chunk) => process.stderr.write(chunk),
    },
    async (client, transport) => {
      await client.connect(transport);
      return useClient(client);
    },
  );
