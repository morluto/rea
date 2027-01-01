import { getEventListeners } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HopperProtocolError } from "./HopperErrors.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { ok } from "../domain/result.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { HopperRequestQueue } from "./HopperRequestQueue.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("HopperRequestQueue deadlines", () => {
  it("expires queued work but keeps an expired active request on the wire until its reply", async () => {
    vi.useFakeTimers();
    const sent: number[] = [];
    const queue = new HopperRequestQueue(({ id }) => sent.push(id));
    const controller = new AbortController();
    const active = queue.run(
      1,
      "analyze_function",
      {},
      { timeoutMs: 25, signal: controller.signal },
    );
    const expired = queue.run(2, "set_comment", {}, { timeoutMs: 10 });
    const next = queue.run(3, "echo", {}, {});

    await vi.advanceTimersByTimeAsync(10);
    await expect(expired).resolves.toMatchObject({
      ok: false,
      error: {
        _tag: "HopperTimeoutError",
        requestId: 2,
        providerState: "not_started",
      },
    });
    expect(queue.hasQueued(2)).toBe(false);
    await vi.advanceTimersByTimeAsync(15);
    controller.abort("too late to change the timeout");
    await expect(active).resolves.toMatchObject({
      ok: false,
      error: {
        _tag: "HopperTimeoutError",
        timeoutMs: 25,
        operation: "analyze_function",
        requestId: 1,
        providerState: "busy",
      },
    });
    expect(sent).toEqual([1]);
    expect(queue.activity()).toMatchObject({
      callerState: "timed_out",
      queuedRequests: 1,
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(queue.accept(1, ok("late"))).toBe(true);
    expect(sent).toEqual([1, 3]);
    queue.accept(3, ok("next"));
    await expect(next).resolves.toEqual(ok("next"));
    expect(queue.activity()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans deadline and abort observers on success before the deadline", async () => {
    vi.useFakeTimers();
    const queue = new HopperRequestQueue(() => {});
    const controller = new AbortController();
    const pending = queue.run(
      1,
      "echo",
      {},
      { timeoutMs: 25, signal: controller.signal },
    );
    queue.accept(1, ok(42));
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    controller.abort();
    await expect(pending).resolves.toEqual(ok(42));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the exact active cancellation distinct from a later timeout", async () => {
    vi.useFakeTimers();
    const queue = new HopperRequestQueue(() => {});
    const controller = new AbortController();
    const pending = queue.run(
      1,
      "echo",
      {},
      { timeoutMs: 25, signal: controller.signal },
    );
    const reason = { source: "active caller" };
    controller.abort(reason);
    const result = await pending;
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("HopperCancelledError");
    expect(result.error.cause).toBe(reason);
    expect(result.error.ownPresentation()).toMatchObject({
      code: "cancelled",
      details: { operation: "hopper", cleanup: "pending", outcome: "unknown" },
    });
    const projected = projectAnalysisError(result.error);
    expect(projected.message).toMatch(
      /after Hopper received it.*may still apply/u,
    );
    expect(projected.message).not.toMatch(/Start it again/u);
    expect(projected.remediation.action).toMatch(
      /binary_session\.analysis_activity.*read the current state/u,
    );
    const oneShot = projectAnalysisError(result.error, "invocation");
    expect(oneShot.remediation.action).toMatch(/read the current state/iu);
    expect(oneShot.remediation.action).not.toMatch(/binary_session/u);
    expect(queue.activity()?.callerState).toBe("cancelled");
    expect(vi.getTimerCount()).toBe(0);
    expect(queue.accept(1, ok("late"))).toBe(true);
    expect(queue.activity()).toBeNull();
  });

  it("does not recreate timers when a progress observer cancels synchronously", async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const queue = new HopperRequestQueue(send);
    const controller = new AbortController();
    const reason = { source: "progress" };
    const pending = queue.run(
      1,
      "echo",
      {},
      {
        timeoutMs: 100,
        signal: controller.signal,
        progress: {
          report: () => {
            controller.abort(reason);
            return Promise.resolve();
          },
        },
      },
    );
    const result = await pending;
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error.cause).toBe(reason);
    expect(result.error.ownPresentation()?.details).toEqual({
      operation: "hopper",
      cleanup: "complete",
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(queue.activity()).toBeNull();
    const next = queue.run(2, "next", {}, {});
    expect(send).toHaveBeenCalledExactlyOnceWith(
      { id: 2, method: "next", params: {} },
      expect.any(Function),
    );
    queue.accept(2, ok(null));
    await next;
  });

  it("cleans all deadlines on teardown, including after an active timeout", async () => {
    vi.useFakeTimers();
    const queue = new HopperRequestQueue(() => {});
    const result = vi.fn();
    const active = queue.run(1, "active", {}, { timeoutMs: 10 }).then(result);
    const queued = queue.run(2, "queued", {}, { timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(10);
    const failure = new HopperProtocolError("closed");
    queue.failAll(failure);
    await active;
    await expect(queued).resolves.toEqual({ ok: false, error: failure });
    expect(result).toHaveBeenCalledTimes(1);
    expect(queue.activity()).toBeNull();
    expect(queue.hasQueued(2)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("HopperRequestQueue deadline admission and races", () => {
  it("removes queued cancelled work and honours cancellation before admission", async () => {
    vi.useFakeTimers();
    const sent: number[] = [];
    const queue = new HopperRequestQueue(({ id }) => sent.push(id));
    const active = queue.run(1, "active", {}, {});
    const controller = new AbortController();
    const queued = queue.run(
      2,
      "queued",
      {},
      { timeoutMs: 100, signal: controller.signal },
    );
    const reason = { source: "waiting caller" };
    controller.abort(reason);
    const preAborted = queue.run(
      3,
      "pre-aborted",
      {},
      { timeoutMs: 100, signal: controller.signal },
    );
    for (const result of await Promise.all([queued, preAborted])) {
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error._tag).toBe("HopperCancelledError");
      expect(result.error.cause).toBe(reason);
      expect(result.error.ownPresentation()?.details).toEqual({
        operation: "hopper",
        cleanup: "complete",
      });
    }
    expect(queue.hasQueued(2)).toBe(false);
    expect(queue.hasQueued(3)).toBe(false);
    expect(queue.activity()?.queuedRequests).toBe(0);
    queue.accept(1, ok(null));
    await active;
    expect(sent).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([NaN, Infinity, -1, 0.5, 2_147_483_648])(
    "rejects invalid deadline %s without sending",
    async (timeoutMs) => {
      vi.useFakeTimers();
      const send = vi.fn();
      const queue = new HopperRequestQueue(send);
      await expect(
        queue.run(1, "echo", {}, { timeoutMs }),
      ).resolves.toMatchObject({
        ok: false,
        error: { _tag: "HopperProtocolError" },
      });
      expect(send).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("expires zero deadlines without sending", async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const queue = new HopperRequestQueue(send);
    await expect(
      queue.run(1, "echo", {}, { timeoutMs: 0 }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        _tag: "HopperTimeoutError",
        timeoutMs: 0,
        providerState: "not_started",
      },
    });
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not fail a request that has not been sent yet", async () => {
    const send = vi.fn();
    const queue = new HopperRequestQueue(send);
    const failedBeforeSend: boolean[] = [];
    const pending = queue.run(
      1,
      "echo",
      {},
      {
        progress: {
          report: () => {
            failedBeforeSend.push(
              queue.failActive(new HopperProtocolError("unattributed")),
            );
            return Promise.resolve();
          },
        },
      },
    );
    expect(failedBeforeSend).toEqual([false]);
    expect(send).toHaveBeenCalledOnce();
    expect(queue.accept(1, ok("sent"))).toBe(true);
    await expect(pending).resolves.toEqual(ok("sent"));
  });

  it("admits the largest Node timer delay as a deadline", async () => {
    vi.useFakeTimers();
    const sent: number[] = [];
    const queue = new HopperRequestQueue(({ id }) => sent.push(id));
    const running = queue.run(
      1,
      "echo",
      {},
      {
        timeoutMs: MAX_NODE_TIMER_DELAY_MS,
      },
    );
    expect(sent).toEqual([1]);
    const teardown = new HopperProtocolError("test teardown");
    queue.failAll(teardown);
    await expect(running).resolves.toEqual({ ok: false, error: teardown });
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("honors elapsed deadlines on reply and dequeue before their timers run", async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const sent: number[] = [];
  const queue = new HopperRequestQueue(({ id }) => sent.push(id));
  const active = queue.run(1, "echo", {}, { timeoutMs: 10 });
  const queued = queue.run(2, "set_comment", {}, { timeoutMs: 10 });
  const next = queue.run(3, "echo", {}, {});
  clock.mockReturnValue(20);

  expect(queue.activity()).toEqual({
    requestId: 1,
    operation: "echo",
    callerState: "waiting",
    elapsedMs: 20,
    queuedRequests: 2,
  });
  expect(queue.accept(1, ok("late"))).toBe(true);
  clock.mockReturnValue(23);
  expect(queue.activity()).toEqual({
    requestId: 3,
    operation: "echo",
    callerState: "waiting",
    elapsedMs: 3,
    queuedRequests: 0,
  });
  await expect(active).resolves.toMatchObject({
    ok: false,
    error: { _tag: "HopperTimeoutError", requestId: 1, providerState: "busy" },
  });
  expect(sent).toEqual([1, 3]);
  await expect(queued).resolves.toMatchObject({
    ok: false,
    error: {
      _tag: "HopperTimeoutError",
      operation: "set_comment",
      requestId: 2,
      providerState: "not_started",
    },
  });
  queue.accept(3, ok("next"));
  await expect(next).resolves.toEqual(ok("next"));
  expect(queue.activity()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("reports elapsed deadlines on abort before either deadline timer runs", async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const sent: number[] = [];
  const queue = new HopperRequestQueue(({ id }) => sent.push(id));
  const controller = new AbortController();
  const options = { timeoutMs: 10, signal: controller.signal };
  const active = queue.run(1, "active", {}, options);
  const queued = queue.run(2, "queued", {}, options);
  const next = queue.run(3, "next", {}, {});
  clock.mockReturnValue(11);
  controller.abort("after the caller deadline");

  await expect(active).resolves.toMatchObject({
    ok: false,
    error: {
      _tag: "HopperTimeoutError",
      requestId: 1,
      timeoutMs: 10,
      providerState: "busy",
    },
  });
  await expect(queued).resolves.toMatchObject({
    ok: false,
    error: {
      _tag: "HopperTimeoutError",
      requestId: 2,
      timeoutMs: 10,
      providerState: "not_started",
    },
  });
  expect(queue.hasQueued(2)).toBe(false);
  expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  expect(queue.activity()).toMatchObject({
    requestId: 1,
    callerState: "timed_out",
    queuedRequests: 1,
  });
  expect(sent).toEqual([1]);
  expect(queue.accept(2, ok("unmatched"))).toBe(false);
  expect(sent).toEqual([1]);
  expect(queue.accept(1, ok("late"))).toBe(true);
  expect(sent).toEqual([1, 3]);
  queue.accept(3, ok("next"));
  await expect(next).resolves.toEqual(ok("next"));
  expect(queue.activity()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["wire", "heartbeat"] as const)(
  "stops %s progress at the deadline before its timer runs",
  async (source) => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const sent: number[] = [];
    const queue = new HopperRequestQueue(({ id }) => sent.push(id));
    const report = vi.fn(async () => {});
    const active = queue.run(
      1,
      "echo",
      {},
      { timeoutMs: 2500, progress: { report } },
    );
    const next = queue.run(2, "next", {}, {});
    const wireEvent = {
      id: 1,
      event: {
        type: "progress",
        phase: "analysis",
        completed: 1,
        total: 2,
        message: "bridge progress",
      },
    } as const;
    const emit =
      source === "wire"
        ? () => expect(queue.acceptEvent(wireEvent)).toBe(true)
        : () => vi.advanceTimersByTime(1000);
    report.mockClear();
    clock.mockReturnValue(1000);
    emit();
    expect(report).toHaveBeenCalledTimes(1);
    report.mockClear();

    clock.mockReturnValue(2500);
    expect(queue.acceptEvent({ ...wireEvent, id: 2 })).toBe(false);
    expect(queue.activity()?.callerState).toBe("waiting");
    emit();
    expect(report).not.toHaveBeenCalled();
    expect(queue.activity()).toMatchObject({
      requestId: 1,
      callerState: "timed_out",
      queuedRequests: 1,
    });
    await expect(active).resolves.toMatchObject({
      ok: false,
      error: {
        _tag: "HopperTimeoutError",
        requestId: 1,
        timeoutMs: 2500,
        providerState: "busy",
      },
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(sent).toEqual([1]);
    expect(queue.accept(1, ok("late"))).toBe(true);
    expect(sent).toEqual([1, 2]);
    queue.accept(2, ok("next"));
    await expect(next).resolves.toEqual(ok("next"));
    expect(queue.activity()).toBeNull();
  },
);

it("preserves bridge teardown failures before elapsed deadline timers run", async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const queue = new HopperRequestQueue(() => {});
  const active = queue.run(1, "active", {}, { timeoutMs: 10 });
  const queued = queue.run(2, "queued", {}, { timeoutMs: 10 });
  clock.mockReturnValue(11);
  const failure = new HopperProtocolError("bridge closed");

  queue.failAll(failure);
  await expect(Promise.all([active, queued])).resolves.toEqual([
    { ok: false, error: failure },
    { ok: false, error: failure },
  ]);
  expect(queue.activity()).toBeNull();
  expect(queue.hasQueued(2)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels callers despite stopped abort propagation while keeping the wire serialized", async () => {
  const sent: number[] = [];
  const queue = new HopperRequestQueue(({ id }) => sent.push(id));
  const controller = new AbortController();
  const { signal } = controller;
  signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const active = queue.run(1, "analyze_function", {}, { signal });
  const queued = queue.run(2, "set_comment", {}, { signal });
  const next = queue.run(3, "echo", {}, {});

  controller.abort();
  expect(queue.activity()).toMatchObject({
    callerState: "cancelled",
    queuedRequests: 1,
  });
  expect(sent).toEqual([1]);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
  await expect(active).resolves.toMatchObject({
    ok: false,
    error: { _tag: "HopperCancelledError", requestSent: true },
  });
  await expect(queued).resolves.toMatchObject({
    ok: false,
    error: { _tag: "HopperCancelledError", requestSent: false },
  });
  expect(queue.accept(1, ok("late"))).toBe(true);
  expect(sent).toEqual([1, 3]);
  queue.accept(3, ok("done"));
  await expect(next).resolves.toEqual(ok("done"));
});

it("releases pending callers when progress closes the bridge before a send", async () => {
  vi.useFakeTimers();
  const sent: number[] = [];
  const queue = new HopperRequestQueue(({ id }) => sent.push(id));
  const controller = new AbortController();
  const options = { signal: controller.signal, timeoutMs: 100 };
  const active = queue.run(1, "first", {}, options);
  const failure = new HopperProtocolError("closed");
  const next = queue.run(
    2,
    "next",
    {},
    {
      ...options,
      progress: {
        report: () => {
          if (queue.activity()?.requestId === 2) queue.failAll(failure);
          return Promise.resolve();
        },
      },
    },
  );
  const waiting = queue.run(3, "waiting", {}, options);
  expect(queue.accept(1, ok(null))).toBe(true);
  await expect(active).resolves.toEqual(ok(null));
  for (const result of await Promise.all([next, waiting])) {
    if (result.ok) throw new Error("Expected teardown");
    expect(result.error).toBe(failure);
  }
  expect(sent).toEqual([1]);
  expect(queue.activity()).toBeNull();
  expect(queue.hasQueued(3)).toBe(false);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  const retry = queue.run(4, "retry", {}, {});
  expect(sent).toEqual([1, 4]);
  queue.accept(4, ok(null));
  await expect(retry).resolves.toEqual(ok(null));
});

it("drains synchronous failures without reentering the sender", async () => {
  let depth = 0;
  let peak = 0;
  const sent: number[] = [];
  const queue = new HopperRequestQueue(({ id }, failed) => {
    sent.push(id);
    depth += 1;
    peak = Math.max(peak, depth);
    if (id !== 1) failed();
    depth -= 1;
  });
  const pending = [1, 2, 3].map((id) => queue.run(id, "ping", {}, {}));
  expect(sent).toEqual([1]);
  queue.accept(1, { ok: true, value: null });
  const results = await Promise.all(pending);
  expect(results.map((result) => result.ok)).toEqual([true, false, false]);
  expect(sent).toEqual([1, 2, 3]);
  expect(peak).toBe(1);
  expect(queue.activity()).toBe(null);
});
