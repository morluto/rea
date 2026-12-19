import type {
  Client,
  CallToolRequestOptions,
} from "@modelcontextprotocol/client";
import type { VerifierCommands } from "./verify-commands.mjs";

export function withArtifactMcp(
  target: string,
  verify: (client: Client) => Promise<void>,
  options?: {
    readonly commands?: VerifierCommands;
    readonly signal?: AbortSignal;
  },
): Promise<void>;

export function artifactMcpCall(
  client: Client,
  parameters: Parameters<Client["callTool"]>[0],
  options?: Omit<CallToolRequestOptions, "toolDefinition">,
): ReturnType<Client["callTool"]>;

export function artifactCliFailure(
  command: string,
  target: string,
  arguments_?: readonly string[],
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<{
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly [key: string]: unknown;
}>;
