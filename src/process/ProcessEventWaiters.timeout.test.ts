import { expect, it } from "vitest";
import { ProcessEventWaiters } from "./ProcessEventWaiters.js";

it("rejects an overflowing delay without registering a waiter", async () => {
  const events = new ProcessEventWaiters();
  const overflow = 2 ** 31;
  await expect(events.wait(false, overflow)).rejects.toThrow(RangeError);
  expect(events.size).toBe(0);
  expect(await events.wait(true, overflow)).toBe(true);
  expect(await events.wait(false, overflow, AbortSignal.abort())).toBe(false);
});
