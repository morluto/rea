import { addAbortListener, once } from "node:events";
import type { Server } from "node:http";

import { isAbortOf } from "../../process/SignalAbort.js";

export const listenHttpServer = async (
  server: Server,
  host: string,
  port: number,
  signal?: AbortSignal,
): Promise<void> => {
  signal?.throwIfAborted();
  const startup = new AbortController();
  const abortListener =
    signal === undefined
      ? undefined
      : addAbortListener(signal, () => {
          startup.abort(signal.reason);
        });
  try {
    server.listen({ host, port, signal: startup.signal });
    await once(server, "listening", { signal: startup.signal });
    startup.signal.throwIfAborted();
  } catch (cause: unknown) {
    if (isAbortOf(cause, startup.signal)) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (
            error === undefined ||
            ("code" in error && error.code === "ERR_SERVER_NOT_RUNNING")
          )
            resolve();
          else reject(error);
        });
        server.closeAllConnections();
      });
      throw startup.signal.reason;
    }
    throw cause;
  } finally {
    abortListener?.[Symbol.dispose]();
  }
};
