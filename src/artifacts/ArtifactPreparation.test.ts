import { expect, it, vi } from "vitest";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { ArtifactReaderFailure } from "../resources/ArtifactReader.js";

it.each(["physical", "cleanup", "waiter-cancelled"] as const)(
  "does not retry another caller's %s failure",
  async (kind) => {
    const first = new AbortController();
    const waiter = new AbortController();
    const reason = new Error("first caller cancelled");
    let reject!: (cause: unknown) => void;
    const pending = new Promise<void>((_resolve, rejectPromise) => {
      reject = rejectPromise;
    });
    const prepare = vi
      .fn<(signal: AbortSignal | undefined) => Promise<void>>()
      .mockReturnValueOnce(pending)
      .mockResolvedValue(undefined);
    const assertOpen = vi.fn();
    const owner = new ArtifactPreparation(prepare, assertOpen);
    const initial = owner.run(first.signal);
    const peer = owner.run(waiter.signal);
    first.abort(reason);
    if (kind === "waiter-cancelled") waiter.abort("waiter stopped");
    const failure =
      kind === "physical"
        ? new Error("read failed")
        : new ArtifactReaderFailure("cancelled", "cancelled", {
            cause: reason,
            ...(kind === "cleanup"
              ? { cleanup: { reason: "close failed", resources: ["file"] } }
              : {}),
          });
    reject(failure);
    await expect(initial).rejects.toBe(failure);
    await expect(peer).rejects.toBe(failure);
    expect(prepare.mock.calls).toEqual([[first.signal]]);
    expect(assertOpen).not.toHaveBeenCalled();

    // A later call can try again after the failed shared preparation settles.
    await expect(owner.run(undefined)).resolves.toBeUndefined();
    expect(prepare.mock.calls).toEqual([[first.signal], [undefined]]);
  },
);

it("shares one replacement when multiple callers survive a peer cancellation", async () => {
  const first = new AbortController();
  const reason = new Error("first caller cancelled");
  let reject!: (cause: unknown) => void;
  const initialWork = new Promise<void>((_resolve, rejectPromise) => {
    reject = rejectPromise;
  });
  let complete!: () => void;
  const replacement = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const prepare = vi
    .fn<(signal: AbortSignal | undefined) => Promise<void>>()
    .mockReturnValueOnce(initialWork)
    .mockReturnValue(replacement);
  const assertOpen = vi.fn();
  const owner = new ArtifactPreparation(prepare, assertOpen);
  const leftCaller = new AbortController();
  const rightCaller = new AbortController();
  const initial = owner.run(first.signal);
  const left = owner.run(leftCaller.signal);
  const right = owner.run(rightCaller.signal);
  first.abort(reason);
  const failure = new ArtifactReaderFailure("cancelled", "cancelled", {
    cause: reason,
  });
  reject(failure);
  await expect(initial).rejects.toBe(failure);
  expect(prepare.mock.calls).toEqual([[first.signal], [leftCaller.signal]]);
  complete();
  await expect(Promise.all([left, right])).resolves.toEqual([
    undefined,
    undefined,
  ]);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(assertOpen.mock.calls).toEqual([
    [leftCaller.signal],
    [rightCaller.signal],
  ]);
});
