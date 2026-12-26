import type { Client, Transport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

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
  options: {
    readonly fixture: Pick<
      import("./verifier-fixture.mjs").VerifierFixture,
      "closeEarly"
    >;
    readonly command: string;
    readonly args: readonly string[];
    readonly env: Readonly<NodeJS.ProcessEnv>;
    readonly name: string;
  },
  useClient: (client: Client) => void | Promise<void>,
): Promise<void>;
