import { createDeferred } from "../../tests/fixtures/deferred.js";
import { listenOnLoopback } from "../../tests/support/listenOnLoopback.js";
import { createServer } from "node:http";

import { expect, it } from "vitest";

import { V8InspectorProvider } from "./V8InspectorProvider.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";

it.each(["/json/version", "/json/list"])(
  "closes the other discovery request when %s fails",
  async (failedPath) => {
    let failedResponse: import("node:http").ServerResponse | undefined;
    let held = false;
    const closed = createDeferred<void>();
    const server = createServer((request, response) => {
      if (request.url === failedPath) {
        failedResponse = response;
      } else {
        held = true;
        request.on("close", closed.resolve);
      }
      if (held) failedResponse?.writeHead(500).end();
    });
    const address = await listenOnLoopback(server);
    const provider = new V8InspectorProvider();
    try {
      const result = await provider.listTargets({
        inspector_endpoint: `http://127.0.0.1:${address.port}`,
      });
      if (result.ok) throw new Error("expected discovery failure");
      expect(projectAnalysisError(result.error).code).toBe("unreadable_output");
      await awaitAcknowledgement(
        closed.promise,
        new Promise<never>(() => undefined),
        "pending discovery socket close",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await provider.close();
    }
  },
);

it("closes both discovery requests and retains caller cancellation", async () => {
  let arrived = 0;
  let released = 0;
  const started = createDeferred<void>();
  const closed = createDeferred<void>();
  const server = createServer((request) => {
    request.on("close", () => {
      if (++released === 2) closed.resolve();
    });
    if (++arrived === 2) started.resolve();
  });
  const address = await listenOnLoopback(server);
  const provider = new V8InspectorProvider();
  const controller = new AbortController();
  const reason = new Error("caller stopped observation");
  const operation = provider.listTargets(
    { inspector_endpoint: `http://127.0.0.1:${address.port}` },
    { signal: controller.signal },
  );
  try {
    await awaitAcknowledgement(
      started.promise,
      operation,
      "both discovery requests",
    );
    controller.abort(reason);
    const result = await operation;
    if (result.ok) throw new Error("expected cancellation");
    expect(result.error.cause).toBe(reason);
    await awaitAcknowledgement(
      closed.promise,
      new Promise<never>(() => undefined),
      "cancelled discovery sockets",
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await provider.close();
  }
});
