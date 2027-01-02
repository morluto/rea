import { listenOnLoopback } from "../../support/listenOnLoopback.js";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";

import { WebSocket } from "ws";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../fixtures/deferred.js";
import {
  phaseArrival,
  phaseGate,
  settledCause,
} from "../../support/lifecycleHarness.js";

import { CdpTargetSessionOwner } from "../../../src/browser/CdpTargetSessionOwner.js";
import { CdpConnection } from "../../../src/browser/CdpConnection.js";
import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { inspectWebPageInputSchema } from "../../../src/domain/browserObservation.js";
import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
} from "../../../src/domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import type { ExecutionOptions } from "../../../src/ports/AnalysisProvider.js";
import { waitFor } from "../../support/testWait.js";

it.each(["connect", "acquireBrowserSocket"] as const)(
  "refuses %s after clean shutdown without inventing retained cleanup",
  async (method) => {
    const owner = new CdpTargetSessionOwner();
    await owner.close();
    const browser = await startFakeCdpBrowser();
    onTestFinished(() => browser.close());
    const endpoint = browser.browserWebSocketUrl;
    const failure = await (
      method === "connect"
        ? owner.connect(endpoint, "inspect_web_page", {}, "not-acquired")
        : owner.acquireBrowserSocket(endpoint, "inspect_web_page", {}, 100)
    ).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(AnalysisCapabilityUnavailableError);
    expect(failure).toMatchObject({
      providerId: "rea-cdp-browser",
      operation: "inspect_web_page",
      cleanupIncomplete: false,
      cleanupResources: [],
    });
    await owner.close();
    expect(browser.openedConnectionCount()).toBe(0);
  },
);

const discoveryFixture = async () => {
  const browser = await startFakeCdpBrowser();
  const owner = new CdpTargetSessionOwner();
  const url = browser.browserWebSocketUrl;
  const acquire = (options: ExecutionOptions = {}) =>
    owner.acquireBrowserSocket(url, "list_browser_targets", options, 5_000);
  const discover = async (options?: ExecutionOptions) => {
    const connection = await acquire(options);
    try {
      const inventory = await connection.send("Target.getTargets");
      owner.admitBrowserSocket(connection);
      return inventory;
    } finally {
      await owner.releaseBrowserSocket(connection);
    }
  };
  const connect = owner.connect.bind(owner);
  const dial = vi.spyOn(owner, "connect");
  onTestFinished(async () => {
    dial.mockRestore();
    try {
      await owner.close();
    } finally {
      await browser.close();
    }
  });
  return { owner, browser, connect, acquire, discover, dial };
};

it.each([
  { confirmed: "neither", connections: 2 },
  { confirmed: "first", connections: 1 },
  { confirmed: "last", connections: 1 },
  { confirmed: "both", connections: 1 },
])(
  "keeps a shared socket only after confirmed discovery ($confirmed)",
  async ({ confirmed, connections }) => {
    const { owner, browser, acquire, discover } = await discoveryFixture();
    const remaining = await acquire();
    const inspect = async (connection: CdpConnection, confirm: boolean) => {
      const reply = await connection.send("Target.getTargets");
      expect(reply.targetInfos).toContainEqual(
        expect.objectContaining({ targetId: "allowed-page" }),
      );
      if (confirm) owner.admitBrowserSocket(connection);
    };
    try {
      const peer = await acquire();
      try {
        expect(peer.transportRoot).toBe(remaining.transportRoot);
        await inspect(peer, confirmed === "first" || confirmed === "both");
      } finally {
        await owner.releaseBrowserSocket(peer);
      }
      await inspect(remaining, confirmed === "last" || confirmed === "both");
    } finally {
      await owner.releaseBrowserSocket(remaining);
    }
    const next = await discover();
    expect(next.targetInfos).toContainEqual(
      expect.objectContaining({ targetId: "allowed-page" }),
    );
    expect(browser.openedConnectionCount()).toBe(connections);
    await owner.close();
    await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
  },
);

it("shares one socket when another discovery starts as the handshake returns", async () => {
  const { owner, browser, connect, discover, dial } = await discoveryFixture();
  const peer = createDeferred<Awaited<ReturnType<typeof discover>>>();
  dial.mockImplementationOnce(async (...args) => {
    const connection = await connect(...args);
    void discover().then(peer.resolve, peer.reject);
    return connection;
  });
  const replies = await Promise.all([discover(), peer.promise]);
  for (const reply of replies)
    expect(reply.targetInfos).toContainEqual(
      expect.objectContaining({ targetId: "allowed-page" }),
    );
  expect(browser.openedConnectionCount()).toBe(1);
  expect(browser.activeConnectionCount()).toBe(1);
  await owner.close();
  await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
});

it.each(["opening", "connected"] as const)(
  "keeps the replacement handshake when a cancelled attempt finishes from %s",
  async (stage) => {
    const { owner, browser, connect, discover, dial } =
      await discoveryFixture();
    const first = phaseGate();
    const second = phaseGate();
    dial
      .mockImplementationOnce(async (...args) => {
        if (stage === "opening") await first.hold();
        const root = await connect(...args);
        if (stage === "connected") await first.hold();
        return root;
      })
      .mockImplementationOnce(async (...args) => {
        const root = await connect(...args);
        await second.hold();
        return root;
      });
    const caller = new AbortController();
    const reason = new Error("cancelled discovery");
    const cancelled = discover({ signal: caller.signal }).catch(
      (error: unknown) => error,
    );
    try {
      await first.reached(cancelled, "first handshake");
      caller.abort(reason);
      const replacement = discover();
      await second.reached(replacement, "replacement handshake");
      first.release();
      expect(await cancelled).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
        operation: "list_browser_targets",
      });
      const peer = discover();
      second.release();
      for (const reply of await Promise.all([replacement, peer]))
        expect(reply.targetInfos).toContainEqual(
          expect.objectContaining({ targetId: "allowed-page" }),
        );
      expect(dial).toHaveBeenCalledTimes(2);
      expect(browser.openedConnectionCount()).toBe(stage === "opening" ? 1 : 2);
      await owner.close();
      await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
    } finally {
      first.release();
      second.release();
    }
  },
);

it.each(["before registration", "during upgrade"] as const)(
  "waits for a late handshake and its active operation when shutdown starts %s",
  async (stage) => {
    const lateUpgrade = phaseGate<string>();
    const browser = await startFakeCdpBrowser({ handshakeGate: lateUpgrade });
    const owner = new CdpTargetSessionOwner();
    const closes: Promise<void>[] = [];
    if (stage === "before registration") {
      const connect = CdpConnection.connect.bind(CdpConnection);
      const dial = vi
        .spyOn(CdpConnection, "connect")
        .mockImplementationOnce((...args) => {
          closes.push(owner.close());
          return connect(...args);
        });
      onTestFinished(() => {
        dial.mockRestore();
      });
    }
    const connecting = owner.connect(
      browser.browserWebSocketUrl,
      "inspect_web_page",
      {},
      "late-handshake",
    );
    onTestFinished(async () => {
      lateUpgrade.release();
      try {
        const connection = await connecting;
        await owner.finish(connection);
      } finally {
        await owner.close();
        await browser.close();
      }
    });

    await lateUpgrade.reached(connecting, "late WebSocket upgrade");
    expect(closes).toHaveLength(stage === "before registration" ? 1 : 0);
    closes.push(owner.close());
    const response = connecting.then((connection) =>
      connection.send("Target.getTargets"),
    );
    const first = Promise.race([...closes, response]);
    lateUpgrade.release();
    await expect(first).resolves.toMatchObject({
      targetInfos: expect.arrayContaining([
        expect.objectContaining({ targetId: "allowed-page" }),
      ]),
    });
    await owner.finish(await connecting);
    await Promise.all(closes);
    expect(browser.openedConnectionCount()).toBe(1);
    await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
  },
);

it.each(["success", "failure"] as const)(
  "joins concurrent finishes through child cleanup %s",
  async (outcome) => {
    const browser = await startFakeCdpBrowser();
    const owner = new CdpTargetSessionOwner();
    const child = phaseGate();
    onTestFinished(async () => {
      child.release();
      await owner.close();
      await browser.close();
    });
    const connection = await owner.connect(
      browser.browserWebSocketUrl,
      "inspect_web_page",
      {},
      "finishing-session",
    );
    const cleanup = vi.fn(async () => {
      await child.hold();
      if (outcome === "failure") throw new Error("child cleanup failed");
    });
    const first = owner.finish(connection, cleanup);
    await child.reached(first, "child cleanup");
    const second = owner.finish(
      connection
        .withOperation("list_browser_targets", 2_000)
        .withOperation("inspect_web_page", 1_000),
      cleanup,
    );
    const duringCleanup =
      outcome === "success" ? owner.close() : owner.retryPending();
    const finished = Promise.allSettled([first, second, duringCleanup]);
    try {
      const inventory = await connection.send("Target.getTargets");
      expect(inventory.targetInfos).toContainEqual(
        expect.objectContaining({ targetId: "allowed-page" }),
      );
    } finally {
      child.release();
    }
    const [original, joined, concurrent] = await finished;
    expect(concurrent.status).toBe("fulfilled");
    expect(cleanup).toHaveBeenCalledTimes(1);
    if (outcome === "failure") {
      if (original.status !== "rejected" || joined.status !== "rejected")
        throw new Error("Both finishes must report the child failure");
      if (!(original.reason instanceof ProviderCleanupError))
        throw new Error("Expected a typed cleanup failure");
      expect(joined.reason).toBe(original.reason);
      expect(original.reason).toMatchObject({
        cleanupIncomplete: true,
        cleanupResources: ["finishing-session"],
      });
      await owner.retryPending();
      expect(original.reason.cleanupIncomplete).toBe(false);
      expect(cleanup).toHaveBeenCalledTimes(1);
    } else {
      expect([original.status, joined.status]).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
    }
    await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
  },
);

it("joins a stalled transport close on retry and leaves the active peer alone", async () => {
  const browser = await startFakeCdpBrowser();
  const owner = new CdpTargetSessionOwner();
  let active: CdpConnection | undefined;
  onTestFinished(async () => {
    if (active !== undefined) await owner.finish(active);
    await owner.close();
    await browser.close();
  });
  const failed = await owner.connect(
    browser.browserWebSocketUrl,
    "inspect_web_page",
    {},
    "failed-session",
  );
  active = await owner.connect(
    browser.browserWebSocketUrl,
    "inspect_web_page",
    {},
    "active-peer",
  );
  const close = vi
    .spyOn(WebSocket.prototype, "close")
    .mockImplementationOnce(() => {
      throw new Error("controlled close failure");
    });
  const forced = phaseArrival();
  const terminate = vi
    .spyOn(WebSocket.prototype, "terminate")
    .mockImplementation(() => forced.arrive());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let failures: readonly unknown[];
  try {
    const finished = owner.finish(failed);
    const outcome = settledCause(finished);
    await forced.reached(finished, "forced close attempt");
    const settled = vi.fn();
    const retry = settledCause(owner.retryPending()).finally(settled);
    await vi.advanceTimersByTimeAsync(999);
    const early = settled.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    failures = await Promise.all([outcome, retry]);
    expect(early).toBe(0);
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(ProviderCleanupError);
      expect(failure).toMatchObject({
        cleanupIncomplete: true,
        cleanupResources: ["failed-session"],
      });
    }
    expect(terminate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    close.mockRestore();
    terminate.mockRestore();
  }

  await owner.retryPending();
  for (const failure of failures)
    expect(failure).toMatchObject({ cleanupIncomplete: false });
  await waitFor(() => expect(browser.activeConnectionCount()).toBe(1));
  const cleanup = vi.fn(async () => undefined);
  await owner.finish(active, cleanup);
  await owner.retryPending();
  await owner.close();
  expect(cleanup).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
  expect(browser.commands.map(({ method }) => method)).not.toContain(
    "Target.closeTarget",
  );
  expect(browser.commands.map(({ method }) => method)).not.toContain(
    "Browser.close",
  );
});

it("accepts asynchronous terminate success only after the close event", async () => {
  const browser = await startFakeCdpBrowser();
  const owner = new CdpTargetSessionOwner();
  onTestFinished(async () => {
    await browser.close();
    await owner.close();
  });
  const connection = await owner.connect(
    browser.browserWebSocketUrl,
    "inspect_web_page",
    {},
    "forced-close",
  );
  const close = vi
    .spyOn(WebSocket.prototype, "close")
    .mockImplementation(() => undefined);
  const terminate = vi
    .spyOn(WebSocket.prototype, "terminate")
    .mockImplementationOnce(() => undefined);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const finished = vi.fn();
  const finishing = owner.finish(connection).finally(finished);
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminate).toHaveBeenCalledTimes(1);
    const [socket] = terminate.mock.contexts;
    if (!(socket instanceof WebSocket))
      throw new Error("Missing forced socket");
    expect(finished).not.toHaveBeenCalled();
    const observedClose = vi.fn();
    socket.once("close", observedClose);
    socket.terminate();
    await finishing;
    expect(observedClose).toHaveBeenCalledBefore(finished);
  } finally {
    vi.useRealTimers();
    close.mockRestore();
    terminate.mockRestore();
  }
  await owner.close();
  await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
});

it("clears returned inspection and shutdown cleanup status only after socket release", async () => {
  const browser = await startFakeCdpBrowser();
  const provider = new CdpBrowserProvider();
  const closing = vi
    .spyOn(CdpConnection.prototype, "close")
    .mockRejectedValue(new Error("controlled transport close failure"));
  onTestFinished(async () => {
    closing.mockRestore();
    await provider.close();
    await browser.close();
  });
  const result = await provider.inspectPage(
    inspectWebPageInputSchema.parse({
      ...browser.approvedPage,
      observation_ms: 0,
    }),
  );
  if (result.ok) throw new Error("Expected retained socket cleanup failure");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.partialObservation).toBeDefined();
  const observation = result.error.partialObservation;
  const retry = await provider.close().catch((cause: unknown) => cause);
  expect(retry).toBeInstanceOf(AnalysisError);
  if (!(retry instanceof AnalysisError))
    throw new Error("Missing retry failure");
  expect(retry.cleanupIncomplete).toBe(true);
  expect(browser.activeConnectionCount()).toBe(1);
  expect(closing).toHaveBeenCalledTimes(2);
  expect(closing.mock.contexts[1]).toBe(closing.mock.contexts[0]);
  closing.mockRestore();
  await provider.close();
  await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(retry.cleanupIncomplete).toBe(false);
  expect(result.error.partialObservation).toBe(observation);
  expect(browser.commands.map(({ method }) => method)).not.toContain(
    "Browser.close",
  );
  expect(browser.commands.map(({ method }) => method)).not.toContain(
    "Target.closeTarget",
  );
});

it("keeps retry aggregates incomplete until every reported socket is released", async () => {
  const browser = await startFakeCdpBrowser();
  const owner = new CdpTargetSessionOwner();
  const first = await owner.connect(
    browser.browserWebSocketUrl,
    "inspect_web_page",
    {},
    "first-socket",
  );
  const second = await owner.connect(
    browser.browserWebSocketUrl,
    "inspect_web_page",
    {},
    "second-socket",
  );
  const active = await owner.connect(
    browser.browserWebSocketUrl,
    "inspect_web_page",
    {},
    "active-peer",
  );
  const firstClose = vi
    .spyOn(first, "close")
    .mockRejectedValue(new Error("first socket close failed"));
  const secondClose = vi
    .spyOn(second, "close")
    .mockRejectedValue(new Error("second socket close failed"));
  onTestFinished(async () => {
    firstClose.mockRestore();
    secondClose.mockRestore();
    await owner.finish(active);
    await owner.close();
    await browser.close();
  });
  const errors = await Promise.all(
    [first, second].map((connection) =>
      owner.finish(connection).catch((cause: unknown) => cause),
    ),
  );
  const aggregate = await owner.retryPending().catch((cause: unknown) => cause);
  if (
    !(aggregate instanceof AnalysisError) ||
    !errors.every((error) => error instanceof AnalysisError)
  )
    throw new Error("Missing typed cleanup errors");
  expect(aggregate.cleanupResources).toEqual(["first-socket", "second-socket"]);
  expect(firstClose).toHaveBeenCalledTimes(2);
  expect(secondClose).toHaveBeenCalledTimes(2);
  firstClose.mockRestore();
  const mixed = await owner.retryPending().catch((cause: unknown) => cause);
  if (!(mixed instanceof AnalysisError))
    throw new Error("Missing mixed retry error");
  expect(errors.map((error) => error.cleanupIncomplete)).toEqual([false, true]);
  expect(aggregate.cleanupIncomplete).toBe(true);
  expect(mixed.cleanupResources).toEqual(["second-socket"]);
  await waitFor(() => expect(browser.activeConnectionCount()).toBe(2));
  expect(secondClose).toHaveBeenCalledTimes(3);
  secondClose.mockRestore();
  await owner.retryPending();
  expect(errors.map((error) => error.cleanupIncomplete)).toEqual([
    false,
    false,
  ]);
  expect(aggregate.cleanupIncomplete).toBe(false);
  expect(mixed.cleanupIncomplete).toBe(false);
  await waitFor(() => expect(browser.activeConnectionCount()).toBe(1));
  const { targetInfos } = await active.send("Target.getTargets");
  expect(targetInfos).toContainEqual(
    expect.objectContaining({ targetId: "allowed-page" }),
  );
  await owner.finish(active);
});

it.each(["upgrade rejection", "last waiter cancellation"] as const)(
  "retains one cold socket cleanup failure after %s and clears its affected callers on retry",
  async (termination) => {
    const http = createServer();
    const sockets = new Set<Duplex>();
    const upgrade = phaseArrival<Duplex>();
    let upgrades = 0;
    http.on("upgrade", (_request, socket) => {
      upgrades += 1;
      sockets.add(socket);
      socket.resume();
      socket.once("end", () => socket.destroy());
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      upgrade.arrive(socket);
    });
    const address = await listenOnLoopback(http);

    const owner = new CdpTargetSessionOwner();
    const closeSpy = vi
      .spyOn(CdpConnection.prototype, "close")
      .mockRejectedValue(new Error("controlled cold socket close failure"));
    const callers = [
      { controller: new AbortController(), operation: "list_browser_targets" },
      { controller: new AbortController(), operation: "inspect_web_page" },
    ] as const;
    const url = `ws://127.0.0.1:${String(address.port)}/devtools/browser/cold`;
    callers[0].controller.signal.addEventListener("abort", (event) => {
      event.stopImmediatePropagation();
    });
    const pending = callers.map(({ controller, operation }) =>
      owner.acquireBrowserSocket(
        url,
        operation,
        { signal: controller.signal },
        5_000,
      ),
    );
    const outcomes = pending.map((request) =>
      request.catch((cause: unknown) => cause),
    );

    onTestFinished(async () => {
      closeSpy.mockRestore();
      for (const { controller } of callers) controller.abort();
      await Promise.allSettled(pending);
      try {
        await owner.close();
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) =>
          http.close((cause) => (cause ? reject(cause) : resolve())),
        );
      }
    });

    const socket = await upgrade.reached(
      Promise.race(pending),
      "cold browser-socket upgrade",
    );
    const cancellation = termination === "last waiter cancellation";
    const reasons = [
      new Error("first caller cancelled"),
      new Error("last caller cancelled"),
    ] as const;
    if (cancellation) {
      callers[0].controller.abort(reasons[0]);
      const firstError = await outcomes[0];
      if (!(firstError instanceof AnalysisCancelledError))
        throw new Error("Expected first waiter cancellation", {
          cause: firstError,
        });
      expect(firstError.cause).toBe(reasons[0]);
      expect(firstError.cleanupIncomplete).toBe(false);
      callers[1].controller.abort(reasons[1]);
    } else socket.destroy();

    const affected = cancellation ? ([1] as const) : ([0, 1] as const);
    const failures = await Promise.all(
      affected.map(async (index) => {
        const failure = await outcomes[index];
        if (!(failure instanceof AnalysisError))
          throw new Error(
            "Expected typed cleanup-incomplete handshake failure",
            { cause: failure },
          );
        expect(failure.cleanupIncomplete).toBe(true);
        expect(failure.cleanupResources).toEqual(["browser-endpoint"]);
        expect(failure.cleanupPrimary).toMatchObject({
          _tag: cancellation
            ? "AnalysisCancelledError"
            : "BrowserObservationError",
          operation: callers[index].operation,
        });
        if (cancellation)
          expect(failure.cleanupPrimary?.cause).toBe(reasons[1]);
        return failure;
      }),
    );
    expect(upgrades).toBe(1);
    await expect(owner.retryPending()).rejects.toBeInstanceOf(AnalysisError);
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(closeSpy.mock.contexts[1]).toBe(closeSpy.mock.contexts[0]);
    closeSpy.mockRestore();
    await owner.retryPending();
    for (const failure of failures)
      expect(failure.cleanupIncomplete).toBe(false);
    await waitFor(() => expect(sockets.size).toBe(0));
  },
);

it.each(["connect", "acquireBrowserSocket"] as const)(
  "cancels %s waiting for a retained transport close to settle",
  async (method) => {
    const browser = await startFakeCdpBrowser();
    const owner = new CdpTargetSessionOwner();
    onTestFinished(async () => {
      await owner.close();
      await browser.close();
    });
    const failed = await owner.connect(
      browser.browserWebSocketUrl,
      "inspect_web_page",
      {},
      "retained-session",
    );
    const close = vi
      .spyOn(WebSocket.prototype, "close")
      .mockImplementationOnce(() => {
        throw new Error("controlled close failure");
      });
    const forced = phaseArrival();
    const terminate = vi
      .spyOn(WebSocket.prototype, "terminate")
      .mockImplementation(() => forced.arrive());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const finishing = settledCause(owner.finish(failed));
    try {
      await forced.reached(finishing, "forced close attempt");
      const controller = new AbortController();
      const reason = new Error(
        "cancelled while retained transport cleanup is retried",
      );
      const operation =
        method === "connect" ? "inspect_web_page" : "list_browser_targets";
      const running =
        method === "connect"
          ? owner.connect(
              browser.browserWebSocketUrl,
              operation,
              { signal: controller.signal },
              "next-session",
            )
          : owner.acquireBrowserSocket(
              browser.browserWebSocketUrl,
              operation,
              { signal: controller.signal },
              5_000,
            );
      const outcome = running.catch((cause: unknown) => cause);
      controller.abort(reason);
      const failure = await Promise.race([
        outcome,
        nextTurn("waiting for the retained transport close" as const),
      ]);
      if (typeof failure === "string") throw new Error(failure);
      expect(failure).toBeInstanceOf(AnalysisCancelledError);
      expect(failure).toMatchObject({ operation, cause: reason });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await outcome).toBe(failure);
    } finally {
      await vi.advanceTimersByTimeAsync(1_000);
      close.mockRestore();
      terminate.mockRestore();
      vi.useRealTimers();
      await finishing;
      await owner.retryPending();
      await owner.close();
    }
  },
);
