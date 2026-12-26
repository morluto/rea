import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { CdpConnection } from "./CdpConnection.js";

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class WebSocket extends EventEmitter {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = WebSocket.OPEN;

    constructor() {
      super();
      queueMicrotask(() => this.emit("open"));
    }

    send(): void {
      // Hold the command open until cancellation or the command deadline.
    }

    close(): void {
      this.readyState = WebSocket.CLOSED;
      queueMicrotask(() => this.emit("close"));
    }

    terminate(): void {
      this.close();
    }
  }
  return { default: WebSocket };
});

const sharedCaller = () => {
  const caller = new AbortController();
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  return caller;
};

it("cancels before the handshake opens on a shared signal", async () => {
  const caller = sharedCaller();
  const reason = new Error("stop opening");
  const opening = CdpConnection.connect(
    "ws://127.0.0.1/",
    "observe_web_session",
    caller.signal,
  );
  caller.abort(reason);
  await expect(opening).rejects.toMatchObject({ cause: reason });
});

it("cancels a pending command before its deadline", async () => {
  const caller = sharedCaller();
  const reason = new Error("stop waiting");
  const connection = closedAfterTest(
    await CdpConnection.connect(
      "ws://127.0.0.1/",
      "observe_web_session",
      undefined,
      { commandTimeoutMs: 100 },
    ),
  );
  const pending = connection.send(
    "Runtime.enable",
    {},
    undefined,
    caller.signal,
  );
  caller.abort(reason);
  await expect(pending).rejects.toMatchObject({ cause: reason });
  expect(connection.isReusable()).toBe(true);
});
