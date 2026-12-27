import {
  McpServer,
  type Icon,
  type RegisteredTool,
  type ServerContext,
  type ScopeChallengeHandler,
  type StandardSchemaWithJSON,
  type ToolAnnotations,
  type ToolCallback,
} from "@modelcontextprotocol/server";

export class RequestTrackingMcpServer extends McpServer {
  readonly #calls = new Set<Promise<unknown>>();
  readonly #drains = new Set<() => void>();
  #tracking = false;

  enableRequestTracking(): void {
    this.#tracking = true;
  }

  override registerTool<
    OutputArgs extends StandardSchemaWithJSON,
    InputArgs extends StandardSchemaWithJSON | undefined = undefined,
  >(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      outputSchema?: OutputArgs;
      annotations?: ToolAnnotations;
      icons?: Icon[];
      scopeChallenge?: ScopeChallengeHandler;
      _meta?: Record<string, unknown>;
    },
    callback: ToolCallback<InputArgs>,
  ): RegisteredTool {
    const tracked =
      config.inputSchema === undefined
        ? (context: ServerContext) =>
            this.runRequest(context.mcpReq.signal, () =>
              (callback as ToolCallback<undefined>)(context),
            )
        : (args: unknown, context: ServerContext) =>
            this.runRequest(context.mcpReq.signal, () =>
              (callback as ToolCallback<StandardSchemaWithJSON>)(args, context),
            );
    return super.registerTool<OutputArgs, InputArgs>(
      name,
      config,
      tracked as ToolCallback<InputArgs>,
    );
  }

  runRequest<T>(
    signal: AbortSignal | undefined,
    callback: () => T | Promise<T>,
  ): T | Promise<T> {
    if (!this.#tracking) return callback();
    // SDK validation can finish after its transport closed. Such a callback
    // must never start work against the next session's shared resources.
    const call = Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return callback();
    });
    this.#calls.add(call);
    return call.finally(() => {
      this.#calls.delete(call);
      if (this.#calls.size === 0 && this.#drains.size > 0) {
        queueMicrotask(() => {
          if (this.#calls.size === 0) for (const wake of this.#drains) wake();
        });
      }
    });
  }

  async drainRequests(timeoutMs?: number): Promise<boolean> {
    if (this.#calls.size === 0) return true;
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (drained: boolean): void => {
        this.#drains.delete(wake);
        clearTimeout(timer);
        resolve(drained);
      };
      const wake = (): void => finish(true);
      this.#drains.add(wake);
      if (timeoutMs !== undefined)
        timer = setTimeout(() => finish(false), timeoutMs);
    });
  }
}
