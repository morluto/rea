import { getEventListeners } from "node:events";
import { expect, it, vi } from "vitest";
import { ProcessEventWaiters } from "./ProcessEventWaiters.js";

it("releases expired polls while other process waits stay live", async () => {
  vi.useFakeTimers();
  const waits = new ProcessEventWaiters();
  const owner = new AbortController();
  try {
    const first = waits.wait(false, undefined);
    const second = waits.wait(false, 100, owner.signal);
    for (let poll = 0; poll < 3; poll++) {
      const pending = waits.wait(false, 1, owner.signal);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBe(false);
      expect(waits.size).toBe(2);
      expect(getEventListeners(owner.signal, "abort")).toHaveLength(1);
    }
    waits.notify();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(waits.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
  } finally {
    waits.notify();
    vi.useRealTimers();
  }
});

it("removes cancelled waits even when abort propagation stops", async () => {
  const waits = new ProcessEventWaiters();
  const owner = new AbortController();
  owner.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const pending = waits.wait(false, undefined, owner.signal);
  owner.abort();
  expect(await pending).toBe(false);
  expect(waits.size).toBe(0);
  expect(await waits.wait(false, undefined, owner.signal)).toBe(false);
  expect(await waits.wait(true, undefined, owner.signal)).toBe(true);
});

it("rejects an overflowing delay without registering a waiter", async () => {
  const events = new ProcessEventWaiters();
  const overflow = 2 ** 31;
  const pending = events.wait(false, overflow);
  expect(events.size).toBe(0);
  await expect(pending).rejects.toThrow(RangeError);
  expect(await events.wait(true, overflow)).toBe(true);
  expect(await events.wait(false, overflow, AbortSignal.abort())).toBe(false);
});
