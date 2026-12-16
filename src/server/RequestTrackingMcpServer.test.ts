import { promiseHooks } from "node:v8";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { expect, it } from "vitest";
import { z } from "zod";

import { RequestTrackingMcpServer } from "./RequestTrackingMcpServer.js";

it.each([false, true])(
  "preserves context-only callbacks with HTTP tracking enabled=%s",
  async (tracking) => {
    const server = new RequestTrackingMcpServer({
      name: "context-only",
      version: "1",
    });
    if (tracking) server.enableRequestTracking();
    server.registerTool("context", {}, (context) => ({
      content: [{ type: "text", text: String(context.mcpReq.signal.aborted) }],
    }));
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "context-client", version: "1" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect((await client.callTool({ name: "context" })).content).toEqual([
        { type: "text", text: "false" },
      ]);
      expect(await server.drainRequests(0)).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  },
);

it("never starts a tool whose asynchronous input validation finishes after transport cancellation", async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const validating = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let calls = 0;
  const server = new RequestTrackingMcpServer({
    name: "validation-race",
    version: "1",
  });
  server.enableRequestTracking();
  server.registerTool(
    "slow_validation",
    {
      inputSchema: z.object({
        value: z.string().refine(async () => {
          entered();
          await gate;
          return true;
        }),
      }),
    },
    () => {
      calls += 1;
      return { content: [] };
    },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "validation-client", version: "1" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    void client
      .callTool({ name: "slow_validation", arguments: { value: "x" } })
      .catch(() => undefined);
    await validating;
    await server.close();
    expect(await server.drainRequests(0)).toBe(true);
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toBe(0);
    expect(await server.drainRequests(0)).toBe(true);
  } finally {
    release();
    await client.close();
    await server.close();
  }
});

it("waits for tracked requests started while drainRequests is awaiting earlier work", async () => {
  const server = new RequestTrackingMcpServer({
    name: "nested-drain",
    version: "1",
  });
  server.enableRequestTracking();

  let releaseOuter!: () => void;
  let releaseInner!: () => void;
  const outerGate = new Promise<void>((resolve) => {
    releaseOuter = resolve;
  });
  const innerGate = new Promise<void>((resolve) => {
    releaseInner = resolve;
  });

  let innerStarted = false;
  let innerDone = false;
  const outer = server.runRequest(undefined, async () => {
    await outerGate;
  });

  let drained = false;
  const draining = server.drainRequests().then((result) => {
    drained = true;
    return result;
  });

  const inner = server.runRequest(undefined, async () => {
    innerStarted = true;
    await innerGate;
    innerDone = true;
  });

  try {
    releaseOuter();
    await outer;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(innerStarted).toBe(true);
    expect(innerDone).toBe(false);
    expect(drained).toBe(false);
    expect(await server.drainRequests(10)).toBe(false);
  } finally {
    releaseOuter();
    releaseInner();
    await Promise.allSettled([outer, inner, draining]);
  }
  await inner;
  expect(await draining).toBe(true);
  expect(innerDone).toBe(true);
  expect(await server.drainRequests(0)).toBe(true);
});

it("retires timed-out drains without releasing the active request", async () => {
  const server = new RequestTrackingMcpServer({
    name: "retry-drain",
    version: "1",
  });
  server.enableRequestTracking();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = server.runRequest(undefined, () => gate);
  const created = new WeakSet<Promise<unknown>>();
  try {
    for (let retry = 0; retry < 8; retry++) {
      // Track only promises allocated synchronously by this drain attempt.
      const stop = promiseHooks.onInit((promise) => {
        created.add(promise);
      });
      let attempt: Promise<boolean>;
      try {
        attempt = server.drainRequests(0);
      } finally {
        stop();
      }
      expect(await attempt).toBe(false);
    }
    const finalDrain = server.drainRequests();
    let lateSettlements = 0;
    const stop = promiseHooks.onSettled((promise) => {
      if (created.has(promise)) lateSettlements++;
    });
    try {
      release();
      await request;
      expect(await finalDrain).toBe(true);
    } finally {
      stop();
    }
    expect(lateSettlements).toBe(0);
  } finally {
    release();
    await request;
    await server.close();
  }
});

it("wakes all active drains when the last tracked handler rejects", async () => {
  const server = new RequestTrackingMcpServer({
    name: "parallel-drains",
    version: "1",
  });
  server.enableRequestTracking();
  const failure = new Error("handler failed");
  try {
    const request = server.runRequest(undefined, () => {
      throw failure;
    });
    const first = server.drainRequests();
    const second = server.drainRequests(1000);
    await expect(request).rejects.toBe(failure);
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  } finally {
    await server.close();
  }
});
