import type { IncomingMessage, Server, ServerResponse } from "node:http";

export function createVerifierHttpServer(
  handleRequest: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<void>,
): {
  readonly server: Server;
  close(): Promise<void>;
};
