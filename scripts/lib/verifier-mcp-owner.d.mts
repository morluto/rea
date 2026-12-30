import type { Client, Transport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import type { VerifierCommands } from "./verifier-command-owner.mjs";
import type { VerifierFixture } from "./verifier-fixture.mjs";

export function registerVerifierMcpCleanup(
  fixture: VerifierFixture,
  client: Pick<Client, "close">,
  transport: Pick<Transport, "close">,
): readonly (() => Promise<unknown>)[];

export class VerifierStdioTransport extends StdioClientTransport {}

type VerifierConnection = {
  client: Client;
  transport: Transport;
  definitions: Map<
    string,
    Awaited<ReturnType<Client["listTools"]>>["tools"][number]
  >;
};

export function createVerifierMcpOwner(): {
  open(client: Client, transport: Transport): Promise<VerifierConnection>;
  closeConnection(connection: VerifierConnection): Promise<void>;
  close(): Promise<void>;
};

type VerifierClientOptions = {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly name: string;
};

export function withVerifierMcpClient<T>(
  options: VerifierClientOptions & {
    readonly commands?: Pick<VerifierCommands, "adopt">;
    readonly cwd?: string;
    readonly version?: string;
    readonly maxFrameBytes?: number;
    readonly onStderr?: (chunk: unknown) => void;
  },
  probe: (
    client: Client,
    transport: import("../../src/process/OwnedMcpStdioTransport.js").OwnedMcpStdioTransport,
  ) => Promise<T>,
): Promise<T>;

export function withLoggedVerifierMcpClient(
  options: {
    readonly entrypoint: string;
    readonly cwd: string;
    readonly env: Readonly<NodeJS.ProcessEnv>;
    readonly name: string;
  },
  useClient: (client: Client) => void | Promise<void>,
): Promise<void>;

export function withFixtureMcpClient(
  options: VerifierClientOptions & {
    readonly fixture: Pick<
      import("./verifier-fixture.mjs").VerifierFixture,
      "closeEarly"
    >;
  },
  useClient: (client: Client) => void | Promise<void>,
): Promise<void>;
