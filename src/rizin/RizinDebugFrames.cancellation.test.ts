import { expect, it, vi } from "vitest";
import { FifoQueue } from "../kernel/FifoQueue.js";
import { waitForFrame } from "./RizinDebugFrames.js";

const frameSession = (): Parameters<typeof waitForFrame>[0] => ({
  frames: new FifoQueue(),
  frameWaiters: [],
  queuedFrameBytes: 0,
  exited: false,
});

it("removes a cancelled waiter before another frame arrives", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const session = frameSession();
  const pending = waitForFrame(session, 20, caller.signal);
  caller.abort(reason);
  const remaining = session.frameWaiters.length;
  await expect(pending).rejects.toMatchObject({ cause: reason });
  expect(remaining).toBe(0);
});

it("clears the waiter and its timer when listener registration fails", async () => {
  const caller = new AbortController();
  const failure = new Error("injected listener registration failure");
  vi.spyOn(caller.signal, "addEventListener").mockImplementation(() => {
    throw failure;
  });
  const session = frameSession();
  vi.useFakeTimers();
  try {
    await expect(waitForFrame(session, 20, caller.signal)).rejects.toBe(
      failure,
    );
    expect(session.frameWaiters).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
