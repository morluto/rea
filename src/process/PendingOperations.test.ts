import { getEventListeners } from "node:events";
import { expect, it } from "vitest";
import { PendingOperations } from "./PendingOperations.js";

it("drains every pending reply even if one failure projection throws", async () => {
  const pending = new PendingOperations<number, string>();
  const owner = new AbortController();
  const replies = Promise.allSettled(
    [1, 2, 3].map((key) =>
      pending.wait(key, {
        signal: owner.signal,
        cancelledValue: () => "cancelled",
      }),
    ),
  );
  const failure = new Error("cannot project reply");
  try {
    pending.failAll((key) => {
      if (key === 2) throw failure;
      return String(key);
    });
    expect(pending.size).toBe(0);
    expect(getEventListeners(owner.signal, "abort")).toHaveLength(0);
    expect(await replies).toEqual([
      { status: "fulfilled", value: "1" },
      { status: "rejected", reason: failure },
      { status: "fulfilled", value: "3" },
    ]);
  } finally {
    owner.abort();
  }
});

it("rejects the wait with the cancellation error after removing the key", async () => {
  const pending = new PendingOperations<number, string>();
  const owner = new AbortController();
  const failure = new Error("cannot project cancellation");
  const reply = pending.wait(1, {
    signal: owner.signal,
    cancelledValue: () => {
      expect(pending.has(1)).toBe(false);
      throw failure;
    },
  });
  owner.abort();
  await expect(reply).rejects.toBe(failure);
  expect(pending.settle(1, "late")).toBe(false);
});
