import { describe, expect, it } from "vitest";

import { phaseGate } from "../../tests/support/lifecycleHarness.js";

import { AbortedWait } from "../process/AbortablePromise.js";
import { MachoEncryptionObservation } from "./MachoEncryptionObservation.js";

const controlledReads = (retry: readonly string[] = []) => {
  const read = phaseGate<AbortSignal, readonly string[]>();
  let starts = 0;
  const observation = new MachoEncryptionObservation(async (signal) => {
    if (++starts > 1) return retry;
    signal.addEventListener("abort", () => read.reject(signal.reason), {
      once: true,
    });
    return read.hold(signal);
  });
  return { observation, read, starts: () => starts };
};

describe("MachoEncryptionObservation", () => {
  it("shares one read between concurrent callers and keeps its result", async () => {
    const { observation, starts, read } = controlledReads();
    const first = observation.observe();
    const second = observation.observe();
    await read.reached(first, "read started");
    expect(starts()).toBe(1);
    read.release(["ciphertext"]);
    expect(await first).toEqual(["ciphertext"]);
    expect(await second).toEqual(["ciphertext"]);
    expect(observation.limitations).toEqual(["ciphertext"]);
    expect(await observation.observe()).toEqual(["ciphertext"]);
    expect(starts()).toBe(1);
  });

  it("ends one caller's wait without stopping the read another still waits on", async () => {
    const { observation, starts, read } = controlledReads();
    const caller = new AbortController();
    const reason = new Error("first caller cancelled");
    const first = observation.observe(caller.signal);
    const second = observation.observe();
    const signal = await read.reached(first, "read started");
    caller.abort(reason);
    const left = await first;
    expect(left).toBeInstanceOf(AbortedWait);
    expect((left as AbortedWait).carried).toBe(reason);
    expect(starts()).toBe(1);
    expect(signal.aborted).toBe(false);
    read.release(["ciphertext"]);
    expect(await second).toEqual(["ciphertext"]);
  });

  it("stops the read with the last caller's reason and reads again later", async () => {
    const { observation, starts, read } = controlledReads();
    const caller = new AbortController();
    const reason = new Error("only caller cancelled");
    const first = observation.observe(caller.signal);
    const signal = await read.reached(first, "read started");
    caller.abort(reason);
    await expect(first).rejects.toBe(reason);
    expect(signal.reason).toBe(reason);
    expect(observation.limitations).toBeUndefined();
    expect(await observation.observe()).toEqual([]);
    expect(starts()).toBe(2);
  });

  it("does not keep a failed read", async () => {
    const { observation, starts, read } = controlledReads(["unknown"]);
    const failure = new Error("descriptor close failed");
    const first = observation.observe();
    await read.reached(first, "read started");
    read.reject(failure);
    await expect(first).rejects.toBe(failure);
    expect(await observation.observe()).toEqual(["unknown"]);
    expect(starts()).toBe(2);
  });

  it.each(["completes", "fails"])(
    "handles a stopped read that %s during drain",
    async (outcome) => {
      const stopped = phaseGate<AbortSignal>();
      let starts = 0;
      const observation = new MachoEncryptionObservation(async (signal) => {
        if (++starts > 1) return ["retry"];
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        await stopped.hold(signal);
        if (outcome === "fails") throw signal.reason;
        return ["ciphertext"];
      });
      const caller = new AbortController();
      const reason = new Error("only caller cancelled");
      const first = observation.observe(caller.signal);
      caller.abort(reason);
      try {
        const signal = await stopped.reached(first, "read cancelled");
        expect(signal.reason).toBe(reason);
        const late = observation.observe();
        expect(starts).toBe(1);
        stopped.release();
        if (outcome === "fails") {
          await expect(first).rejects.toBe(reason);
          expect(await late).toEqual(["retry"]);
          expect(starts).toBe(2);
        } else {
          const left = await first;
          expect(left).toBeInstanceOf(AbortedWait);
          expect((left as AbortedWait).carried).toBe(reason);
          expect(await late).toEqual(["ciphertext"]);
          expect(observation.limitations).toEqual(["ciphertext"]);
          expect(await observation.observe()).toEqual(["ciphertext"]);
          expect(starts).toBe(1);
        }
      } finally {
        stopped.release();
      }
    },
  );
});
