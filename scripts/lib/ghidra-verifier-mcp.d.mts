import type { Client } from "@modelcontextprotocol/client";
import type { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { GhidraVerifierTimeouts } from "./ghidra-verifier-timeouts.mjs";

type GhidraVerifierRequestOptions = GhidraVerifierTimeouts["requestOptions"] & {
  readonly signal?: AbortSignal;
};

export interface GhidraVerifierMcpClient<Reply> {
  connect(
    transport: unknown,
    options: GhidraVerifierRequestOptions,
  ): Promise<void>;
  callTool(
    request: unknown,
    options: GhidraVerifierRequestOptions,
  ): Promise<Reply>;
}

export function createGhidraVerifierMcpOperations<Reply>(
  client: GhidraVerifierMcpClient<Reply>,
  requestOptions: GhidraVerifierRequestOptions,
): {
  connect(transport: unknown): Promise<void>;
  callTool(request: unknown): Promise<Reply>;
  decodedCall<Name extends string, Value>(
    decode: (reply: Reply, name: Name) => Value,
    beforeCall?: () => void,
  ): (name: Name, args?: Record<string, unknown>) => Promise<Awaited<Value>>;
};

export function createGhidraVerifierMcpSession(
  entrypoint: string,
  env: Readonly<NodeJS.ProcessEnv>,
  name: string,
): {
  readonly client: Client;
  readonly transport: StdioClientTransport;
  readonly readStderr: () => string;
};
