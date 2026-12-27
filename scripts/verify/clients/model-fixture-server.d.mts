import type { IncomingMessage, ServerResponse } from "node:http";

export interface ModelFixtureServer {
  readonly origin: string;
  readonly failure: string | undefined;
  close(): Promise<void>;
}

export function readModelFixtureBody(
  request: IncomingMessage,
  budgetMessage?: string,
): Promise<unknown>;

export function createModelFixtureServer(
  handleRequest: (
    request: IncomingMessage,
    response: ServerResponse,
    recordFailure: (cause: unknown) => string,
  ) => Promise<void>,
): Promise<ModelFixtureServer>;
