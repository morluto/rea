import { getEventListeners } from "node:events";
import { expect, it } from "vitest";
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
