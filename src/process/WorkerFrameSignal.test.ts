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

it.each(["interrupted", "frame"] as const)(
  "disposes output-close forwarding when %s wins",
  async (winner) => {
    const owner = new AbortController();
    const stopPropagation = (event: Event) => event.stopImmediatePropagation();
    owner.signal.addEventListener("abort", stopPropagation, { once: true });
    const frames = new WorkerFrameSignal();
    let forwarded: AbortSignal | undefined;
    const supervisor = {
      waitForOutputClose: (_timeout?: number, signal?: AbortSignal) => {
        if (signal === undefined)
          throw new Error("expected output-close signal");
        forwarded = signal;
        return new Promise<boolean>((resolve) => {
          signal.addEventListener("abort", () => resolve(false), {
            once: true,
          });
        });
      },
    };

    const pending = frames.waitForOutputClose(supervisor, owner.signal);
    const reason = new Error("cancelled while waiting for output close");
    if (winner === "interrupted") owner.abort(reason);
    frames.wake("frame");
    expect(await pending).toBe(winner);
    if (forwarded === undefined) throw new Error("expected a forwarded signal");
    expect(forwarded.aborted).toBe(true);
    if (winner === "interrupted") expect(forwarded.reason).toBe(reason);
    expect(getEventListeners(forwarded, "abort")).toEqual([]);
    expect(getEventListeners(owner.signal, "abort")).toEqual(
      winner === "frame" ? [stopPropagation] : [],
    );
  },
);
