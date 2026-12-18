import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  closeVerifierResources,
  withVerifierCleanup,
} from "./verifier-cleanup.mjs";
import { completeEvidenceClient } from "./complete-evidence.mjs";

export class VerifierStdioTransport extends StdioClientTransport {
  #closing;

  close() {
    if (this.#closing !== undefined) return this.#closing;
    this.#closing = super.close().catch((error) => {
      this.#closing = undefined;
      throw error;
    });
    return this.#closing;
  }
}

export function createVerifierMcpOwner() {
  const owned = new Set();
  const closeConnection = async (connection) => {
    await closeVerifierResources([
      () => connection.client.close(),
      () => connection.transport.close(),
    ]);
    owned.delete(connection);
  };
  return {
    async open(client, transport) {
      const connection = { client, transport, definitions: new Map() };
      owned.add(connection);
      try {
        await client.connect(transport);
        connection.definitions = new Map(
          (await client.listTools()).tools.map((tool) => [tool.name, tool]),
        );
        return connection;
      } catch (cause) {
        return withVerifierCleanup(() => {
          throw cause;
        }, [() => closeConnection(connection)]);
      }
    },
    closeConnection,
    close() {
      return closeVerifierResources(
        [...owned].map((connection) => () => closeConnection(connection)),
      );
    },
  };
}

export async function withLoggedVerifierMcpClient(
  { entrypoint, cwd, env, name },
  useClient,
) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entrypoint, "mcp"],
    cwd,
    env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const client = completeEvidenceClient(new Client({ name, version: "1" }));
  try {
    await client.connect(transport, { timeout: 30_000 });
    await useClient(client);
  } catch (cause) {
    process.stderr.write(stderr);
    throw cause;
  } finally {
    await client.close();
  }
}

export async function withFixtureMcpClient(
  { fixture, command, args, env, name },
  useClient,
) {
  const client = completeEvidenceClient(new Client({ name, version: "1" }));
  const transport = new StdioClientTransport({
    command,
    args,
    env,
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    await useClient(client);
  } finally {
    await fixture.closeEarly([() => client.close(), () => transport.close()]);
  }
}
