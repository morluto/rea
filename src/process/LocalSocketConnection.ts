import { addAbortListener } from "node:events";
import { createConnection, type Socket } from "node:net";
import { err, ok, type Result } from "../domain/result.js";

type LocalSocketTarget =
  | { readonly path: string }
  | { readonly host: string; readonly port: number };
type LocalSocketFailure =
  | { readonly kind: "error"; readonly cause: Error }
  | { readonly kind: "cancelled"; readonly reason: unknown };

export const connectLocalSocketOnce = (
  target: LocalSocketTarget,
  signal: AbortSignal,
): Promise<Result<Socket, LocalSocketFailure>> =>
  signal.aborted
    ? Promise.resolve(err({ kind: "cancelled", reason: signal.reason }))
    : new Promise((resolve) => {
        let socket: Socket;
        try {
          socket =
            "path" in target
              ? createConnection(target.path)
              : createConnection({ host: target.host, port: target.port });
        } catch (cause) {
          if (!(cause instanceof Error)) throw cause;
          resolve(err({ kind: "error", cause }));
          return;
        }
        const detach = (): void => {
          socket.off("connect", onConnect);
          socket.off("error", onError);
          listener[Symbol.dispose]();
        };
        const onConnect = (): void => {
          detach();
          resolve(ok(socket));
        };
        const onError = (cause: Error): void => {
          detach();
          socket.destroy();
          resolve(err({ kind: "error", cause }));
        };
        const onAbort = (): void => {
          detach();
          socket.destroy();
          resolve(err({ kind: "cancelled", reason: signal.reason }));
        };
        socket.once("connect", onConnect);
        socket.once("error", onError);
        const listener = addAbortListener(signal, onAbort);
        if (signal.aborted) onAbort();
      });

export interface LocalSocketHandlers {
  readonly reader: {
    readonly push: (chunk: Buffer) => void;
    readonly finish: () => void;
  };
  readonly error: () => void;
  readonly close: () => void;
}

export interface AttachedLocalSocket {
  readonly socket: Socket;
  readonly detach: () => void;
}

export const attachLocalSocket = (
  socket: Socket,
  handlers: LocalSocketHandlers,
): AttachedLocalSocket => {
  const { reader, error, close } = handlers;
  const data = (chunk: Buffer) => reader.push(chunk);
  const end = () => reader.finish();
  socket.on("data", data);
  socket.on("end", end);
  socket.on("error", error);
  socket.on("close", close);
  return {
    socket,
    detach: () => {
      socket.off("data", data);
      socket.off("end", end);
      socket.off("error", error);
      socket.off("close", close);
    },
  };
};
