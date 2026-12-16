import { expect, it } from "vitest";
import { SerialTaskQueue } from "./SerialTaskQueue.js";

it("keeps early releases behind an active queue owner", async () => {
  const queue = new SerialTaskQueue();
  const active = queue.reserveTurn();
  const cancelled = queue.reserveTurn();
  cancelled.releaseTurn();
  let started = false;
  let drained = false;
  const drain = queue.drain().then(() => {
    drained = true;
  });
  const later = queue.run(() => {
    started = true;
  });
  await Promise.resolve();
  expect(started).toBe(false);
  expect(drained).toBe(false);
  active.releaseTurn();
  await drain;
  await later;
  expect(started).toBe(true);
  await queue.drain();
});
