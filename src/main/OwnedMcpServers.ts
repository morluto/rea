import { RetryableClose } from "../kernel/RetryableClose.js";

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
    const attempt = new RetryableClose();
    const ownedClose = (): Promise<void> =>
      attempt.run(async () => {
        await Promise.resolve().then(close);
        this.servers.delete(server);
      });
    this.servers.set(server, ownedClose);
    if (closeServer === undefined) server.close = ownedClose;
    return server;
  }

  closeAll(): Promise<PromiseSettledResult<void>[]> {
    this.accepting = false;
    return Promise.allSettled(
      [...this.servers.values()].map((close) => Promise.resolve().then(close)),
    );
  }
}
