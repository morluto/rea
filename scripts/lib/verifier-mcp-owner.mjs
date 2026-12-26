import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/client/stdio";
import {
  closeVerifierResources,
  withVerifierCleanup,
} from "./verifier-cleanup.mjs";
import { onceConfirmed } from "./verifier-fixture.mjs";
import { completeEvidenceClient } from "./complete-evidence.mjs";
import { createOwnedMcpStdioTransport } from "./owned-mcp-stdio.mjs";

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

export function registerVerifierMcpCleanup(fixture, client, transport) {
  return [
    fixture.releaseAfter(onceConfirmed(() => client.close())),
    fixture.releaseAfter(onceConfirmed(() => transport.close())),
  ];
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

async function createVerifierClient({ command, args, cwd, env, name }) {
  const transport = await createOwnedMcpStdioTransport({
    command,
    arguments: args,
    cwd,
    hostEnvironment: getDefaultEnvironment(),
    env,
    expectedCommand: null,
    sweepTokenOwnedProcesses: true,
  });
  const client = completeEvidenceClient(new Client({ name, version: "1" }));
  return { client, transport };
}

export async function withLoggedVerifierMcpClient(
  { entrypoint, cwd, env, name },
  useClient,
) {
  const { client, transport } = await createVerifierClient({
    command: process.execPath,
    args: [entrypoint, "mcp"],
    cwd,
    env,
    name,
  });
  await withVerifierCleanup(async () => {
    try {
      await client.connect(transport, { timeout: 30_000 });
      await useClient(client);
    } catch (cause) {
      const stderr = transport.diagnostics()?.stderr;
      if (stderr) process.stderr.write(stderr);
      throw cause;
    }
  }, [() => client.close(), () => transport.close()]);
}

export async function withFixtureMcpClient({ fixture, ...options }, useClient) {
  const { client, transport } = await createVerifierClient(options);
  await withVerifierCleanup(async () => {
    await client.connect(transport);
    await useClient(client);
  }, [
    () => fixture.closeEarly([() => client.close(), () => transport.close()]),
  ]);
}
