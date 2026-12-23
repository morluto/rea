import type { Client } from "@modelcontextprotocol/client";

export function verifyGhidraAddressBoundaries(
  client: Pick<Client, "callTool">,
  entry: string,
  cli: (command: string, address: string, flags: string[]) => Promise<unknown>,
  options?: { readonly mutable?: boolean },
): Promise<void>;
