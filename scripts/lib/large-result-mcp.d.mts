import type { Client } from "@modelcontextprotocol/client";
import type { VerifierCommands } from "./verifier-command-owner.mjs";

export function withLargeResultMcp<T>(
  options: {
    readonly commands?: Pick<VerifierCommands, "adopt">;
    readonly entrypoint: string;
    readonly environment: Readonly<NodeJS.ProcessEnv>;
    readonly maxBufferSize: number;
  },
  useClient: (client: Client) => Promise<T>,
): Promise<T>;
