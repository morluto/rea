import { expect, it } from "vitest";
import { HopperRequestQueue } from "./HopperRequestQueue.js";

it("drains synchronous failures without reentering the sender", async () => {
  let depth = 0;
  let peak = 0;
  const sent: number[] = [];
  const queue = new HopperRequestQueue(({ id }, failed) => {
    sent.push(id);
    depth += 1;
    peak = Math.max(peak, depth);
    if (id !== 1) failed();
    depth -= 1;
  });
  const pending = [1, 2, 3].map((id) => queue.run(id, "ping", {}, {}));
  expect(sent).toEqual([1]);
  queue.accept(1, { ok: true, value: null });
  const results = await Promise.all(pending);
  expect(results.map((result) => result.ok)).toEqual([true, false, false]);
  expect(sent).toEqual([1, 2, 3]);
  expect(peak).toBe(1);
  expect(queue.activity()).toBe(null);
});
