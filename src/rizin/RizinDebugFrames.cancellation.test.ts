import { expect, it } from "vitest";
import { FifoQueue } from "../kernel/FifoQueue.js";
import { waitForFrame } from "./RizinDebugFrames.js";

it("removes a cancelled waiter before another frame arrives", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const session: Parameters<typeof waitForFrame>[0] = {
    frames: new FifoQueue(),
    frameWaiters: [],
    queuedFrameBytes: 0,
    exited: false,
  };
  const pending = waitForFrame(session, 20, caller.signal);
  caller.abort(reason);
  const remaining = session.frameWaiters.length;
  await expect(pending).rejects.toMatchObject({ cause: reason });
  expect(remaining).toBe(0);
});
