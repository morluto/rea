import { expect, it } from "vitest";
import { KunaRunSlots } from "./KunaRunSlots.js";

it.each(["stop", "release"] as const)(
  "does not grant a cancelled waiter after an earlier %s listener",
  async (mode) => {
    const slots = new KunaRunSlots(1);
    const active = await slots.acquire(new AbortController().signal);
    if (active === undefined) throw new Error("Expected the initial slot");
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => {
      if (mode === "stop") event.stopImmediatePropagation();
      else active();
    });
    const cancelled = slots.acquire(controller.signal);
    const next = slots.acquire(new AbortController().signal);
    controller.abort(new Error("caller stopped"));
    active();
    const result = await cancelled;
    result?.();
    const following = await next;
    following?.();
    expect(result).toBeUndefined();
    expect(following).toBeTypeOf("function");
    const recovered = await slots.acquire(new AbortController().signal);
    expect(recovered).toBeTypeOf("function");
    recovered?.();
  },
);

it("keeps the configured capacity after cancellation and repeated releases", async () => {
  const slots = new KunaRunSlots(2);
  const signal = new AbortController().signal;
  const first = await slots.acquire(signal);
  const second = await slots.acquire(signal);
  if (first === undefined || second === undefined)
    throw new Error("Expected two slots");
  const controller = new AbortController();
  const cancelled = slots.acquire(controller.signal);
  let granted = 0;
  const next = slots.acquire(signal).then((release) => {
    granted += 1;
    return release;
  });
  const last = slots.acquire(signal).then((release) => {
    granted += 1;
    return release;
  });
  controller.abort();
  expect(await cancelled).toBeUndefined();
  first();
  first();
  const releaseNext = await next;
  expect(granted).toBe(1);
  second();
  const releaseLast = await last;
  expect(granted).toBe(2);
  releaseNext?.();
  releaseLast?.();
  releaseLast?.();
  expect(await slots.acquire(AbortSignal.abort())).toBeUndefined();
  const one = await slots.acquire(signal);
  const two = await slots.acquire(signal);
  let extra = false;
  const third = slots.acquire(signal).then((release) => {
    extra = true;
    return release;
  });
  await Promise.resolve();
  expect(extra).toBe(false);
  one?.();
  (await third)?.();
  two?.();
});
