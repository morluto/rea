import { getEventListeners } from "node:events";
import { expect, it } from "vitest";
import { ProcessEventWaiters } from "./ProcessEventWaiters.js";
import { WorkerFrameSignal } from "./WorkerFrameSignal.js";

it("releases every pending frame wait and its abort listener on worker reset", async () => {
  const frames = new WorkerFrameSignal();
  const owner = new AbortController();
  const pending = [frames.wait(owner.signal), frames.wait(owner.signal)];
  try {
    frames.clear();
    expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
    const next = frames.wait(owner.signal);
    frames.wake("frame");
    expect(await next).toBe("frame");
  } finally {
    owner.abort();
  }
  expect(await Promise.all(pending)).toEqual(["failure", "failure"]);
});

it("interrupts a frame wait even when another owner listener stops propagation", async () => {
  const owner = new AbortController();
  owner.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const frames = new WorkerFrameSignal();
  const pending = frames.wait(owner.signal);
  owner.abort();
  frames.wake("frame");
  expect(await pending).toBe("interrupted");
  expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
});

it.each(["interrupted", "frame", "closed"] as const)(
  "disposes output-close forwarding when %s wins",
  async (winner) => {
    const owner = new AbortController();
    const stopPropagation = (event: Event) => event.stopImmediatePropagation();
    owner.signal.addEventListener("abort", stopPropagation, { once: true });
    const frames = new WorkerFrameSignal();
    let forwarded: AbortSignal | undefined;
    const close = new ProcessEventWaiters();
    const supervisor = {
      waitForOutputClose: (timeout?: number, signal?: AbortSignal) => {
        forwarded = signal;
        return close.wait(false, timeout, signal);
      },
    };

    const pending = frames.waitForOutputClose(supervisor, owner.signal);
    const reason = new Error("cancelled while waiting for output close");
    if (winner === "interrupted") owner.abort(reason);
    if (winner === "closed") close.notify();
    else frames.wake("frame");
    expect(await pending).toBe(winner);
    expect(close.size).toBe(0);
    if (forwarded === undefined) throw new Error("expected a forwarded signal");
    expect(forwarded.aborted).toBe(true);
    if (winner === "interrupted") expect(forwarded.reason).toBe(reason);
    expect(getEventListeners(forwarded, "abort")).toEqual([]);
    expect(getEventListeners(owner.signal, "abort")).toEqual(
      winner === "interrupted" ? [] : [stopPropagation],
    );
  },
);

it.each(["closed", "interrupted", "failure"] as const)(
  "delivers the last buffered frame even when %s wins the exit wait",
  async (winner) => {
    const frames = new WorkerFrameSignal();
    const owner = new AbortController();
    const queue: string[] = [];
    const close = new ProcessEventWaiters();
    const supervisor = {
      waitForOutputClose: (timeout?: number, signal?: AbortSignal) =>
        close.wait(false, timeout, signal),
    };
    const result = frames.readAfterExit(supervisor, owner.signal, () =>
      queue.shift(),
    );
    expect(close.size).toBe(1);
    if (winner === "closed") close.notify();
    else if (winner === "interrupted") owner.abort();
    else frames.wake("failure");
    queue.push("last");
    expect(await result).toEqual({ kind: "frame", frame: "last" });
    expect(queue).toHaveLength(0);
    expect(close.size).toBe(0);
    expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
  },
);
