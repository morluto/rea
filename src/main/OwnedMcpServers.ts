/** Own the exact close capabilities of every published SDK instance. */
export class OwnedMcpServers<Server extends { close(): Promise<void> }> {
  private readonly servers = new Map<Server, () => Promise<void>>();
  private accepting = true;

  create(
    factory: () => Server,
    closeServer?: (server: Server) => Promise<void>,
  ): Server {
    if (!this.accepting) throw new Error("MCP connection is closed");
    const server = factory();
    const close =
      closeServer === undefined
        ? server.close.bind(server)
        : () => closeServer(server);
    let attempt: Promise<void> | undefined;
    const ownedClose = (): Promise<void> => {
      attempt ??= Promise.resolve()
        .then(close)
        .then(
          () => {
            this.servers.delete(server);
          },
          (cause: unknown) => {
            attempt = undefined;
            throw cause;
          },
        );
      return attempt;
    };
    this.servers.set(server, ownedClose);
    // A materialized runtime shares an SDK instance with the protocol owner.
    if (closeServer === undefined) server.close = ownedClose;
    return server;
  }

  /** Seal publication before snapshotting; failed close capabilities stay owned. */
  closeAll(): Promise<PromiseSettledResult<void>[]> {
    this.accepting = false;
    return Promise.allSettled(
      [...this.servers.values()].map((close) => Promise.resolve().then(close)),
    );
  }
}
