import { getEventListeners } from "node:events";
import { createServer, type Server } from "node:http";
import type { ListenOptions } from "node:net";

import { expect, it, vi } from "vitest";

import { phaseArrival } from "../../../tests/support/lifecycleHarness.js";

import { listenHttpServer } from "./listenHttpServer.js";

const callerReason = { caller: "stop startup" };

/**
 * A server whose listen fails with `failure` and then sees the caller abort,
 * both before startup observes either.
 */
const failingServer = (
  failure: unknown,
  controller: AbortController,
): Server => {
  const server = createServer();
  server.listen = (() => {
    setImmediate(() => {
      server.emit("error", failure);
      controller.abort(callerReason);
    });
    return server;
  }) as Server["listen"];
  return server;
};

it.each([
  [
    "the caller's own abort error",
    Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
      code: "ABORT_ERR",
      cause: callerReason,
    }),
    true,
  ],
  ["the caller's abort reason", callerReason, true],
  [
    "an abort error carrying another reason",
    Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
      code: "ABORT_ERR",
      cause: { other: "deadline" },
    }),
    false,
  ],
  [
    "a reasonless AbortError",
    new DOMException("Aborted elsewhere", "AbortError"),
    false,
  ],
] as const)(
  "reports %s during startup as the caller's cancellation: %s",
  async (_label, failure, cancelled) => {
    const controller = new AbortController();
    const server = failingServer(failure, controller);
    const rejected = await listenHttpServer(
      server,
      "127.0.0.1",
      0,
      controller.signal,
    ).catch((cause: unknown) => cause);
    expect(rejected).toBe(cancelled ? callerReason : failure);
  },
);

it("cancels a pending listen when another abort listener stops propagation", async () => {
  const controller = new AbortController();
  controller.signal.addEventListener(
    "abort",
    (event) => {
      event.stopImmediatePropagation();
    },
    { once: true },
  );
  const server = createServer();
  const listenStarted = phaseArrival<AbortSignal | undefined>();
  const closeSpy = vi.spyOn(server, "close");
  const closeAllConnectionsSpy = vi.spyOn(server, "closeAllConnections");
  server.listen = ((options: ListenOptions) => {
    listenStarted.arrive(options.signal);
    return server;
  }) as Server["listen"];

  const pending = listenHttpServer(server, "127.0.0.1", 0, controller.signal);
  try {
    const startupSignal = await listenStarted.reached(
      pending,
      "HTTP server listen",
    );
    controller.abort(callerReason);

    expect(startupSignal?.aborted).toBe(true);
    expect(startupSignal?.reason).toBe(callerReason);
    await expect(pending).rejects.toBe(callerReason);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeAllConnectionsSpy).toHaveBeenCalledTimes(1);
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  } finally {
    // Release the fake startup even when an earlier assertion fails.
    server.emit("listening");
    await pending.catch(() => {});
    closeAllConnectionsSpy.mockRestore();
    closeSpy.mockRestore();
  }
});

it("closes a real listening server when aborted on listening past stopImmediatePropagation", async () => {
  const controller = new AbortController();
  controller.signal.addEventListener(
    "abort",
    (event) => {
      event.stopImmediatePropagation();
    },
    { once: true },
  );
  const server = createServer();
  server.once("listening", () => {
    controller.abort(callerReason);
  });

  try {
    await expect(
      listenHttpServer(server, "127.0.0.1", 0, controller.signal),
    ).rejects.toBe(callerReason);
    expect(server.listening).toBe(false);
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  } finally {
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("disposes its abort listener after listening and keeps the server open on later aborts", async () => {
  const controller = new AbortController();
  const server = createServer();
  try {
    await listenHttpServer(server, "127.0.0.1", 0, controller.signal);
    expect(server.listening).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);

    controller.abort(callerReason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(server.listening).toBe(true);
  } finally {
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
