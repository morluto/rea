import { createDeferred } from "../../tests/fixtures/deferred.js";
import { expect, it } from "vitest";

import { CallerAbort, cancelledBy } from "../domain/analysisErrorCore.js";
import { AbortedWait, waitForAbortable } from "./AbortablePromise.js";

it("carries the reason an abortable wait observed into its cancellation", async () => {
  const controller = new AbortController();
  const reason = new CallerAbort("client-disconnected");
  const waiting = waitForAbortable(
    new Promise<never>(() => undefined),
    controller.signal,
  );
  controller.abort(reason);

  const waited = await waiting;
  if (!(waited instanceof AbortedWait))
    throw new Error("Expected the abort to win", { cause: waited });
  expect(cancelledBy("wait", waited).cause).toBe(reason);
});

it("returns the pre-abort reason and still observes a producer rejection", async () => {
  const reason = "already cancelled";
  const rejected = Promise.reject(new Error("late producer failure"));
  const waited = await waitForAbortable(rejected, AbortSignal.abort(reason));

  expect(waited).toEqual(new AbortedWait(reason));
  await new Promise<void>((resolve) => setImmediate(resolve));
});

it("observes cancellation even when an earlier listener stops propagation", async () => {
  const controller = new AbortController();
  controller.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const producer = createDeferred<string>();
  const wait = waitForAbortable(producer.promise, controller.signal);
  const reason = new Error("cancelled during wait");
  controller.abort(reason);
  producer.resolve("late");
  expect(await wait).toEqual(new AbortedWait(reason));
});
