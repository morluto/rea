import { describe, expect, it } from "vitest";

import { waitFor } from "../../tests/support/testWait.js";

import { AbortedWait } from "../process/AbortablePromise.js";
import { MachoEncryptionObservation } from "./MachoEncryptionObservation.js";

/** A read the test settles; each start records the signal it was given. */
const controlledReads = () => {
  const starts: AbortSignal[] = [];
  const pending: {
    resolve(value: readonly string[]): void;
    reject(cause: unknown): void;
  }[] = [];
  const observation = new MachoEncryptionObservation(
    (signal) =>
      new Promise<readonly string[]>((resolve, reject) => {
        starts.push(signal);
        pending.push({ resolve, reject });
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  return { observation, starts, pending };
};

describe("MachoEncryptionObservation", () => {
  it("shares one read between concurrent callers and keeps its result", async () => {
    const { observation, starts, pending } = controlledReads();
    const first = observation.observe();
    const second = observation.observe();
    await Promise.resolve();
    expect(starts).toHaveLength(1);
    pending[0]!.resolve(["ciphertext"]);
    expect(await first).toEqual(["ciphertext"]);
    expect(await second).toEqual(["ciphertext"]);
    expect(observation.limitations).toEqual(["ciphertext"]);
    expect(await observation.observe()).toEqual(["ciphertext"]);
    expect(starts).toHaveLength(1);
  });

  it("ends one caller's wait without stopping the read another still waits on", async () => {
    const { observation, starts, pending } = controlledReads();
    const caller = new AbortController();
    const reason = new Error("first caller cancelled");
    const first = observation.observe(caller.signal);
    const second = observation.observe();
    await Promise.resolve();
    caller.abort(reason);
    const left = await first;
    expect(left).toBeInstanceOf(AbortedWait);
    expect((left as AbortedWait).carried).toBe(reason);
    expect(starts[0]!.aborted).toBe(false);
    pending[0]!.resolve(["ciphertext"]);
    expect(await second).toEqual(["ciphertext"]);
  });

  it("stops the read with the last caller's reason and reads again later", async () => {
    const { observation, starts, pending } = controlledReads();
    const caller = new AbortController();
    const reason = new Error("only caller cancelled");
    const first = observation.observe(caller.signal);
    await Promise.resolve();
    caller.abort(reason);
    await expect(first).rejects.toBe(reason);
    expect(starts[0]!.reason).toBe(reason);
    expect(observation.limitations).toBeUndefined();
    const next = observation.observe();
    await Promise.resolve();
    expect(starts).toHaveLength(2);
    pending[1]!.resolve([]);
    expect(await next).toEqual([]);
  });

  it("returns the last caller's cancellation when the read it stopped completes anyway, and keeps that result", async () => {
    let finish: ((limitations: readonly string[]) => void) | undefined;
    const starts: AbortSignal[] = [];
    const observation = new MachoEncryptionObservation(
      (signal) =>
        new Promise<readonly string[]>((resolve) => {
          starts.push(signal);
          finish = resolve;
        }),
    );
    const caller = new AbortController();
    const reason = new Error("only caller cancelled");
    const first = observation.observe(caller.signal);
    await Promise.resolve();
    caller.abort(reason);
    await waitFor(() => {
      expect(starts[0]?.aborted).toBe(true);
    });
    finish?.(["ciphertext"]);
    const left = await first;
    expect(left).toBeInstanceOf(AbortedWait);
    expect((left as AbortedWait).carried).toBe(reason);
    expect(observation.limitations).toEqual(["ciphertext"]);
    expect(await observation.observe()).toEqual(["ciphertext"]);
    expect(starts).toHaveLength(1);
  });

  it("does not keep a failed read", async () => {
    const { observation, starts, pending } = controlledReads();
    const failure = new Error("descriptor close failed");
    const first = observation.observe();
    await Promise.resolve();
    pending[0]!.reject(failure);
    await expect(first).rejects.toBe(failure);
    const next = observation.observe();
    await Promise.resolve();
    expect(starts).toHaveLength(2);
    pending[1]!.resolve(["unknown"]);
    expect(await next).toEqual(["unknown"]);
  });

  it("lets a caller arriving while a stopped read drains read again", async () => {
    let release: (() => void) | undefined;
    const starts: AbortSignal[] = [];
    const observation = new MachoEncryptionObservation(async (signal) => {
      starts.push(signal);
      if (starts.length > 1) return ["ciphertext"];
      // The stopped read finishes its cleanup only when the test allows it.
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          release = resolve;
        });
      });
      throw signal.reason;
    });
    const caller = new AbortController();
    const first = observation.observe(caller.signal);
    await Promise.resolve();
    caller.abort(new Error("cancelled"));
    await waitFor(() => {
      expect(starts[0]?.aborted).toBe(true);
    });
    const late = observation.observe();
    release?.();
    await expect(first).rejects.toBeInstanceOf(Error);
    expect(await late).toEqual(["ciphertext"]);
    expect(starts).toHaveLength(2);
  });
});
