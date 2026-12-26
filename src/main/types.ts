import type { Readable } from "node:stream";
import type { McpServerFactory } from "@modelcontextprotocol/server";
import type { Logger } from "pino";

import type { OptionalProviderLoadResult } from "../ports/OptionalObservationProviders.js";

export interface McpServerHandle {
  readonly prepareShutdown?: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface McpServeOptions {
  readonly onerror?: (error: Error) => void;
  readonly logger?: Logger;
  readonly signal?: AbortSignal;
  readonly bufferedStdin?: readonly Buffer[] | undefined;
}

export type McpServe = (
  factory: McpServerFactory,
  options: McpServeOptions,
) => McpServerHandle | Promise<McpServerHandle>;

export interface RuntimeDependencies {
  readonly transport?: "stdio" | "http";
  readonly captureShutdown?: (shutdown: () => Promise<void>) => void;
  readonly startupSignal?: AbortSignal;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin?: Readable | undefined;
  readonly serve: McpServe;
  readonly writeStderr: (text: string) => void;
  readonly setExitCode: (code: number) => void;
  readonly registerShutdown: (handler: () => void) => () => void;
  readonly createServer?: typeof import("../server/createServer.js").createServer;
  readonly closeServer?: (
    server: ReturnType<typeof import("../server/createServer.js").createServer>,
  ) => Promise<void>;
  readonly loadOptionalProviders?: () => Promise<OptionalProviderLoadResult>;
}
