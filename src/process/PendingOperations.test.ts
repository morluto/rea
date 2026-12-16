import { getEventListeners } from "node:events";
import { expect, it, vi } from "vitest";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { PendingOperations } from "./PendingOperations.js";

it("drains every pending reply even if one failure projection throws", async () => {
  const pending = new PendingOperations<number, string>();
  const owner = new AbortController();
  const replies = Promise.allSettled(
    [1, 2, 3].map((key) =>
      pending.wait(key, {
        signal: owner.signal,
        cancelledValue: () => "cancelled",
      }),
    ),
  );
  const failure = new Error("cannot project reply");
  try {
    pending.failAll((key) => {
      if (key === 2) throw failure;
      return String(key);
    });
    expect(pending.size).toBe(0);
    expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
    expect(await replies).toEqual([
      { status: "fulfilled", value: "1" },
      { status: "rejected", reason: failure },
      { status: "fulfilled", value: "3" },
    ]);
  } finally {
    owner.abort();
  }
});

it("releases the timer before projecting a cancellation that throws", async () => {
  vi.useFakeTimers();
  const pending = new PendingOperations<number, string>();
  const owner = new AbortController();
  const failure = new Error("cannot project cancellation");
  try {
    const reply = pending.wait(1, {
      signal: owner.signal,
      timeoutMs: 1_000,
      timeoutValue: () => "late timeout",
      cancelledValue: () => {
        expect(pending.has(1)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        throw failure;
      },
    });
    const rejected = expect(reply).rejects.toBe(failure);
    owner.abort();
    await rejected;
    expect(pending.settle(1, "late")).toBe(false);
  } finally {
    owner.abort();
    vi.useRealTimers();
  }
});

it("rejects a timed-out wait with its original projection error", async () => {
  vi.useFakeTimers();
  const pending = new PendingOperations<number, string>();
  const owner = new AbortController();
  const failure = new Error("cannot project timeout");
  try {
    const reply = pending.wait(1, {
      signal: owner.signal,
      timeoutMs: 1_000,
      cancelledValue: () => "cancelled",
      timeoutValue: () => {
        expect(pending.has(1)).toBe(false);
        expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
        throw failure;
      },
    });
    const rejected = expect(reply).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    expect(pending.settle(1, "late")).toBe(false);
  } finally {
    owner.abort();
    vi.useRealTimers();
  }
});

it("cancels a pending reply when a prior listener stops propagation", async () => {
  const owner = new AbortController();
  owner.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const pending = new PendingOperations<number, string>();
  const reply = pending.wait(1, {
    signal: owner.signal,
    cancelledValue: () => "cancelled",
  });
  owner.abort();
  expect(pending.settle(1, "late")).toBe(false);
  expect(await reply).toBe("cancelled");
  expect(pending.size).toBe(0);
  expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
});

it("returns a rejected promise when an already-aborted wait cannot project cancellation", async () => {
  const pending = new PendingOperations<number, string>();
  const signal = AbortSignal.abort();
  const failure = new Error("cannot project cancellation");
  await expect(
    pending.wait(1, {
      signal,
      cancelledValue: () => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
  expect(pending.size).toBe(0);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

it("keeps replacement waits registered during a failed batch", async () => {
  const pending = new PendingOperations<number, string>();
  const wait = (key: number) =>
    pending.wait(key, { cancelledValue: () => "cancelled" });
  const original = [wait(1), wait(2)];
  const retries: Promise<string>[] = [];
  pending.failAll((key) => {
    if (key === 1 && retries.length === 0) {
      pending.settle(2, "completed");
      retries.push(wait(1), wait(2));
    }
    return "failed";
  });
  expect(await Promise.all(original)).toEqual(["failed", "completed"]);
  expect(pending.settle(1, "first")).toBe(true);
  expect(pending.settle(2, "second")).toBe(true);
  expect(await Promise.all(retries)).toEqual(["first", "second"]);
});

it("rejects invalid delays before registering a pending reply", async () => {
  const pending = new PendingOperations<number, string>();
  const owner = new AbortController();
  vi.useFakeTimers();
  const wait = (timeoutMs: number) =>
    pending.wait(1, {
      signal: owner.signal,
      cancelledValue: () => "cancelled",
      timeoutMs,
      timeoutValue: () => "timeout",
    });
  try {
    for (const delay of [MAX_NODE_TIMER_DELAY_MS + 1, Infinity, NaN, -1]) {
      expect(() => wait(delay)).toThrow(RangeError);
      expect(pending.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
    }
    for (const delay of [0, MAX_NODE_TIMER_DELAY_MS]) {
      const reply = wait(delay);
      pending.settle(1, "ok");
      expect(await reply).toBe("ok");
    }
  } finally {
    owner.abort();
    vi.useRealTimers();
  }
});

it("keeps duplicate-key and already-aborted precedence over an invalid delay", async () => {
  const pending = new PendingOperations<number, string>();
  const first = pending.wait(1, { cancelledValue: () => "cancelled" });
  const options = {
    signal: AbortSignal.abort(),
    timeoutMs: Infinity,
    timeoutValue: () => "timeout",
    cancelledValue: () => "cancelled",
  };
  try {
    expect(() => pending.wait(1, options)).toThrow("duplicate_key");
    await expect(pending.wait(2, options)).resolves.toBe("cancelled");
    expect(pending.size).toBe(1);
  } finally {
    pending.failAll(() => "done");
    await first;
  }
});
