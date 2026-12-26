import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { SerialTaskQueue } from "./SerialTaskQueue.js";

it("keeps early releases behind an active queue owner", async () => {
  const queue = new SerialTaskQueue();
  const active = queue.reserveTurn();
  queue.reserveTurn().releaseTurn();
  const events: string[] = [];
  const drain = queue.drain().then(() => events.push("drained"));
  const later = queue.run(() => events.push("started"));
  await setImmediate();
  expect(events).toEqual([]);
  active.releaseTurn();
  await Promise.all([drain, later]);
  expect(events).toEqual(["drained", "started"]);
});
