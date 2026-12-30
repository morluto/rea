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

async function createVerifierClient({
  command,
  args,
  cwd,
  env,
  name,
  version = "1",
  maxFrameBytes,
  onStderr,
}) {
  const transport = await createOwnedMcpStdioTransport({
    command,
    arguments: args,
    cwd,
    hostEnvironment: getDefaultEnvironment(),
    env,
    expectedCommand: null,
    sweepTokenOwnedProcesses: true,
    maxFrameBytes,
    onStderr,
  });
  const client = completeEvidenceClient(new Client({ name, version }));
  return { client, transport };
}

export async function withVerifierMcpClient({ commands, ...options }, probe) {
  const { client, transport } = await createVerifierClient(options);
  const close = async (owner, resource) => {
    try {
      await owner.close();
    } catch (cause) {
      commands?.adopt(owner, resource);
      throw cause;
    }
  };
  return withVerifierCleanup(
    () => probe(client, transport),
    [
      () => close(client, "packaged MCP client"),
      () => close(transport, "packaged MCP transport"),
    ],
  );
}

export async function withLoggedVerifierMcpClient(
  { entrypoint, cwd, env, name },
  useClient,
) {
  await withVerifierMcpClient(
    {
      command: process.execPath,
      args: [entrypoint, "mcp"],
      cwd,
      env,
      name,
    },
    async (client, transport) => {
      try {
        await client.connect(transport, { timeout: 30_000 });
        await useClient(client);
      } catch (cause) {
        const stderr = transport.diagnostics()?.stderr;
        if (stderr) process.stderr.write(stderr);
        throw cause;
      }
    },
  );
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
