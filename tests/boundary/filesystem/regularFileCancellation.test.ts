import type { FileHandle } from "node:fs/promises";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

import {
  withRegularFile,
  readRegularFile,
  RegularFileReadFailure,
  retryRegularFileCleanup,
  retryRegularFileCleanupFailures,
  RetainedRegularFileCleanupFailure,
  bindRegularFileCleanup,
} from "../../../src/process/RegularFileRead.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { RegularFileOperationCancelled } from "../../../src/filesystem/RegularFile.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import {
  RegularFileCleanupFailure,
  RegularFileCancelled,
  withOwnedRegularFile,
} from "../../../src/filesystem/OwnedRegularFile.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import { phaseGate, settledCause } from "../../support/lifecycleHarness.js";
import { interceptFileCloses } from "../../support/interceptFileCloses.js";

afterEach(() => vi.restoreAllMocks());

const inputFile = async (
  bytes: string | Buffer = "fixture bytes",
): Promise<string> => {
  const root = await createTestTempDirectory("rea-regular-file-");
  const path = join(root, "input.txt");
  await writeFile(path, bytes);
  return path;
};

it.each(
  (["completed", "failed"] as const).flatMap((outcome) =>
    [1, 2].map((abortAttempt) => ({ outcome, abortAttempt })),
  ),
)(
  "keeps one lease after a $outcome read cancelled on close attempt $abortAttempt",
  async ({ outcome, abortAttempt }) => {
    const path = await inputFile("completed bytes");
    const resources = closedAfterTest(new ArtifactResourceScope());
    const controller = new AbortController();
    const reason = { caller: "cancel during final close" };
    const primary = new Error("physical read refused");
    let denied = true;
    const owners: OwnedFileHandle[] = [];
    interceptFileCloses(async ({ owner, close }) => {
      owners.push(owner);
      if (owners.length === abortAttempt) controller.abort(reason);
      if (denied) throw new Error("controlled close denial");
      await close();
    });
    const failure: unknown = await withRegularFile(
      path,
      async (handle) => {
        if (outcome === "failed") throw primary;
        return handle.readFile();
      },
      { resources, signal: controller.signal },
    ).catch((cause: unknown) => cause);
    if (!(failure instanceof RetainedRegularFileCleanupFailure))
      throw new Error("Expected exact retained cleanup capability");
    expect(failure.outcome).toEqual(
      outcome === "completed"
        ? { kind: "completed", value: Buffer.from("completed bytes") }
        : { kind: "failed", cause: primary },
    );
    expect(failure.completionCancellation).toEqual(
      outcome === "completed" ? { reason } : undefined,
    );
    const error = new ProviderCleanupError("test", [path], {});
    bindRegularFileCleanup(failure, error);
    const retried = await retryRegularFileCleanup(failure, resources);
    expect(retried.failure).toBe(failure);
    expect(retried.cleanupLease).toBe(failure.cleanupLease);
    expect(error.cleanupIncomplete).toBe(true);
    denied = false;
    await retryRegularFileCleanup(failure, resources);
    expect(error.cleanupIncomplete).toBe(false);
    await resources.close();
    expect(owners).toHaveLength(4);
    expect(owners.every((owner) => owner === failure.owner)).toBe(true);
    expect(failure.owner.handle.fd).toBe(-1);
  },
);

it.each(
  (["checkpoint", "completion", "cleanup"] as const).flatMap((kind) =>
    ["before admission", "during read"].flatMap((stage) =>
      [
        { scoped: false, retryClose: false },
        { scoped: true, retryClose: false },
        ...(stage === "during read"
          ? [{ scoped: true, retryClose: true }]
          : []),
      ].map((scenario) => ({ kind, stage, ...scenario })),
    ),
  ),
)(
  "keeps a $kind caller reason opaque $stage with scope=$scoped, close retry=$retryClose",
  async ({ kind, stage, scoped, retryClose }) => {
    const path = await inputFile();
    const callerOwner = closedAfterTest(
      new OwnedFileHandle(await open(path, "r")),
    );
    const close = vi.spyOn(callerOwner, "close");
    const nestedReason = new Error("nested reason");
    const outcome = { kind: "completed", value: "caller-owned value" } as const;
    const reason =
      kind === "checkpoint"
        ? new RegularFileOperationCancelled(nestedReason)
        : kind === "completion"
          ? new RegularFileCancelled("/caller-selected-path", callerOwner, {
              outcome,
              reason: nestedReason,
            })
          : new RegularFileCleanupFailure({
              path: "/caller-selected-path",
              owner: callerOwner,
              outcome,
              cleanupCause: nestedReason,
            });
    const controller = new AbortController();
    if (stage === "before admission") controller.abort(reason);
    const resources = scoped
      ? closedAfterTest(new ArtifactResourceScope())
      : undefined;
    let admitted: FileHandle | undefined;
    const read = vi.fn(async (handle: FileHandle) => {
      admitted = handle;
      await handle.readFile();
      if (retryClose)
        vi.spyOn(handle, "close").mockRejectedValueOnce(
          new Error("transient descriptor close failure"),
        );
      controller.abort(reason);
      controller.signal.throwIfAborted();
      return "unexpected";
    });
    await expect(
      withRegularFile(path, read, {
        signal: controller.signal,
        ...(resources === undefined ? {} : { resources }),
      }),
    ).rejects.toBe(reason);
    expect(read).toHaveBeenCalledTimes(stage === "during read" ? 1 : 0);
    if (admitted !== undefined) expect(admitted.fd).toBe(-1);
    expect(close).not.toHaveBeenCalled();
    expect(callerOwner.handle.fd).toBeGreaterThanOrEqual(0);
    expect(resources?.hasPending ?? false).toBe(false);
  },
);

const foreignCleanupFailure = async (): Promise<RegularFileCleanupFailure> => {
  const path = await inputFile("foreign owner bytes");
  return new RegularFileCleanupFailure({
    path,
    owner: closedAfterTest(new OwnedFileHandle(await open(path, "r"))),
    outcome: { kind: "completed", value: "foreign value" },
    cleanupCause: new Error("foreign cleanup failure"),
  });
};

const failReads = async (input: string, fail: () => never): Promise<void> => {
  const probe = await open(input, "r");
  const { dev, ino } = await probe.stat();
  const prototype = probe.constructor.prototype as {
    read: (...arguments_: never[]) => Promise<unknown>;
  };
  await probe.close();
  const nativeRead = prototype.read;
  vi.spyOn(prototype, "read").mockImplementation(async function (
    this: FileHandle,
    ...arguments_: never[]
  ) {
    const state = await this.stat();
    if (state.dev === dev && state.ino === ino) fail();
    return nativeRead.apply(this, arguments_);
  });
};

it("preserves a cleanup-shaped physical read rejection without borrowing its owner", async () => {
  const input = await inputFile();
  const reason = await foreignCleanupFailure();
  await failReads(input, () => {
    throw reason;
  });
  await expect(readRegularFile(input)).rejects.toBe(reason);
  expect(reason.owner.handle.fd).toBeGreaterThanOrEqual(0);
});

it("retries only the owned close when a cleanup-shaped physical read remains pending", async () => {
  const input = await inputFile();
  const reason = await foreignCleanupFailure();
  const controller = new AbortController();
  await failReads(input, () => {
    controller.abort(reason);
    throw reason;
  });
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockRejectedValueOnce(new Error("owned close failure 1"))
    .mockRejectedValueOnce(new Error("owned close failure 2"));
  const resources = closedAfterTest(new ArtifactResourceScope());
  const failure = await readRegularFile(input, {
    resources,
    signal: controller.signal,
  }).catch((cause: unknown) => cause);
  if (!(failure instanceof RegularFileCleanupFailure))
    throw new Error("Expected the opened input owner to remain retained");
  expect(failure.outcome).toMatchObject({ kind: "failed", cause: reason });
  expect(failure.operationFailure).toBeDefined();

  const retried = await retryRegularFileCleanupFailures(failure, resources);
  expect(retried.primary).toBe(reason);
  expect(retried.failures).toEqual([failure]);
  expect(retried.cleanup).toBeUndefined();
  expect(close).toHaveBeenCalledTimes(3);
  expect(close.mock.contexts.every((owner) => owner === failure.owner)).toBe(
    true,
  );
  expect(failure.owner.handle.fd).toBe(-1);
  expect(reason.owner.handle.fd).toBeGreaterThanOrEqual(0);
});

it("retains physical read provenance for an opted-in caller after close retry", async () => {
  const input = await inputFile();
  const reason = await foreignCleanupFailure();
  const controller = new AbortController();
  await failReads(input, () => {
    controller.abort(reason);
    throw reason;
  });
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockRejectedValueOnce(new Error("transient owned close failure"));
  const resources = closedAfterTest(new ArtifactResourceScope());
  const cancellationFailure = vi.fn(
    (cause: unknown) => new Error("cancelled", { cause }),
  );
  const failure = await readRegularFile(input, {
    resources,
    signal: controller.signal,
    cancellationFailure,
  }).catch((cause: unknown) => cause);
  if (!(failure instanceof RegularFileReadFailure))
    throw new Error("Expected the physical read failure marker");
  expect(failure.operationCause).toBe(reason);
  expect(cancellationFailure).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(2);
  expect(resources.hasPending).toBe(false);
  expect(reason.owner.handle.fd).toBeGreaterThanOrEqual(0);
});

it.each([false, true])(
  "preserves a nested read cancellation with the same signal=%s",
  async (sameSignal) => {
    const bytes = Buffer.from("nested read bytes");
    const path = await inputFile(bytes);
    const outer = new AbortController();
    const inner = sameSignal ? outer : new AbortController();
    const reason = new Error("nested caller cancellation");
    let outerHandle: FileHandle | undefined;
    let innerHandle: FileHandle | undefined;
    const failure: unknown = await withRegularFile(
      path,
      async (handle) => {
        outerHandle = handle;
        return withOwnedRegularFile(
          path,
          { signal: inner.signal },
          async ({ handle: nested }) => {
            innerHandle = nested;
            const value = await nested.readFile();
            const close = nested.close.bind(nested);
            vi.spyOn(nested, "close").mockImplementation(async () => {
              await close();
              inner.abort(reason);
            });
            return value;
          },
        );
      },
      { signal: outer.signal },
    ).catch((cause: unknown) => cause);
    if (!(failure instanceof RegularFileCancelled))
      throw new Error("Expected the nested operation's completed observations");
    expect(failure.path).toBe(path);
    expect(failure.reason).toBe(reason);
    expect(failure.outcome).toEqual({ kind: "completed", value: bytes });
    expect(failure.owner.handle).toBe(innerHandle);
    expect(outerHandle?.fd).toBe(-1);
    expect(innerHandle?.fd).toBe(-1);
  },
);

it.each(
  (["metadata", "close"] as const).flatMap((stage) =>
    [false, true].map((scoped) => ({ stage, scoped })),
  ),
)(
  "observes cancellation after $stage with scope=$scoped",
  async ({ stage, scoped }) => {
    const bytes = Buffer.from("unchanged fixture bytes");
    const path = await inputFile(bytes);
    const controller = new AbortController();
    const reason = new Error("cancel during file finalization");
    const resources = scoped
      ? closedAfterTest(new ArtifactResourceScope())
      : undefined;
    let admitted: FileHandle | undefined;
    await expect(
      withRegularFile(
        path,
        async (handle) => {
          admitted = handle;
          const value = await handle.readFile();
          if (stage === "metadata") {
            const stat = handle.stat.bind(handle);
            vi.spyOn(handle, "stat").mockImplementation(async () => {
              const metadata = await stat();
              controller.abort(reason);
              return metadata;
            });
          } else {
            const close = handle.close.bind(handle);
            vi.spyOn(handle, "close").mockImplementation(async () => {
              await close();
              controller.abort(reason);
            });
          }
          return value;
        },
        { signal: controller.signal, ...(resources ? { resources } : {}) },
      ),
    ).rejects.toBe(reason);
    expect(admitted?.fd).toBe(-1);
    expect(resources?.hasPending ?? false).toBe(false);
    await resources?.retryCleanup();
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
  },
);

it("observes cancellation during a recovered descriptor close", async () => {
  const path = await inputFile();
  const controller = new AbortController();
  const reason = new Error("cancel during close retry");
  const resources = closedAfterTest(new ArtifactResourceScope());
  let attempts = 0;
  interceptFileCloses(async ({ close }) => {
    if (++attempts === 1) throw new Error("transient close failure");
    await close();
    controller.abort(reason);
  });
  await expect(
    withRegularFile(path, (handle) => handle.readFile(), {
      signal: controller.signal,
      resources,
    }),
  ).rejects.toBe(reason);
  expect(attempts).toBe(2);
  expect(resources.hasPending).toBe(false);
  await resources.retryCleanup();
});

it.each(["completed", "failed"] as const)(
  "retains the physical read outcome when close fails after cancellation: %s",
  async (outcome) => {
    const path = await inputFile();
    const controller = new AbortController();
    const reason = new Error("cancel during failed close");
    const primary = new Error("existing read failure");
    const cleanupCause = new Error("injected close failure");
    const retained: OwnedFileHandle[] = [];
    vi.spyOn(OwnedFileHandle.prototype, "close").mockImplementationOnce(
      async () => {
        controller.abort(reason);
        throw cleanupCause;
      },
    );
    const failure: unknown = await withOwnedRegularFile(
      path,
      {
        signal: controller.signal,
        retainFailedClose: (owner) => retained.push(closedAfterTest(owner)),
      },
      async ({ handle }) => {
        const bytes = await handle.readFile();
        if (outcome === "failed") throw primary;
        return bytes;
      },
    ).catch((cause: unknown) => cause);
    if (!(failure instanceof RegularFileCleanupFailure))
      throw new Error("Expected the retained close owner");
    expect(failure.outcome).toEqual(
      outcome === "failed"
        ? { kind: "failed", cause: primary }
        : { kind: "completed", value: Buffer.from("fixture bytes") },
    );
    expect(failure.cleanupCause).toBe(cleanupCause);
    expect(retained).toHaveLength(1);
    expect(retained[0]).toBe(failure.owner);
    expect(failure.owner.handle.fd).toBeGreaterThanOrEqual(0);
    await failure.owner.close();
    expect(failure.owner.handle.fd).toBe(-1);
  },
);

it.each(
  [
    null,
    "caller stopped",
    new Error("caller stopped"),
    new RegularFileOperationCancelled(new Error("nested reason")),
  ].flatMap((reason) =>
    [false, true].map((retryFails) => ({ reason, retryFails })),
  ),
)(
  "projects the exact checkpoint reason after application cleanup retry fails=$retryFails ($reason)",
  async ({ reason, retryFails }) => {
    const path = await inputFile("file bytes");
    const controller = new AbortController();
    const resources = closedAfterTest(new ArtifactResourceScope());
    let allowClose = false;
    interceptFileCloses(async ({ close }) => {
      if (!allowClose) throw new Error("close unavailable");
      await close();
    });
    const failure: unknown = await withRegularFile(
      path,
      async () => {
        controller.abort(reason);
        return "completed callback";
      },
      { signal: controller.signal },
    ).catch((cause: unknown) => cause);
    if (!(failure instanceof RegularFileCleanupFailure))
      throw new Error("Missing checkpoint cleanup owner");
    closedAfterTest(failure.owner);
    allowClose = !retryFails;
    const retried = await retryRegularFileCleanup(failure, resources);
    expect(retried.outcome.kind).toBe("failed");
    if (retried.outcome.kind !== "failed")
      throw new Error("Lost cancellation outcome");
    expect(retried.outcome.cause).toBe(reason);
    expect(retried.cleanup !== undefined).toBe(retryFails);
    expect(resources.hasPending).toBe(retryFails);
  },
);

it.each(["raw", "mapped"] as const)(
  "leaves a pending descriptor retry on %s cancellation without opening another file",
  async (mode) => {
    const path = await inputFile();
    const resources = closedAfterTest(new ArtifactResourceScope());
    const retry = phaseGate<OwnedFileHandle>();
    const attempts: OwnedFileHandle[] = [];
    interceptFileCloses(async ({ owner, close }) => {
      attempts.push(owner);
      if (attempts.length <= 2) throw new Error("prior close refused");
      if (attempts.length === 3) await retry.hold(owner);
      await close();
    });
    const failure = await settledCause(readRegularFile(path, { resources }));
    if (!(failure instanceof RetainedRegularFileCleanupFailure))
      throw new Error("expected a retained descriptor");
    const waiting = new AbortController();
    const reason = new RegularFileReadFailure(new Error("caller-owned reason"));
    const mapped = new Error("mapped cancellation");
    const cancellationFailure = vi.fn(() => mapped);
    const admit = vi.fn();
    const pending = settledCause(
      readRegularFile(path, {
        resources,
        signal: waiting.signal,
        admit,
        ...(mode === "raw" ? {} : { cancellationFailure }),
      }),
    );
    const survivor = readRegularFile(path, { resources });
    try {
      const owner = await retry.reached(pending, "retained close");
      waiting.abort(reason);
      expect(await Promise.race([pending, nextTurn("still waiting")])).toBe(
        mode === "raw" ? reason : mapped,
      );
      expect(cancellationFailure.mock.calls).toEqual(
        mode === "raw" ? [] : [[reason]],
      );
      expect(attempts).toHaveLength(3);
      expect(attempts.every((item) => item === owner)).toBe(true);
      expect(owner).toBe(failure.owner);
      expect(owner.handle.fd).toBeGreaterThanOrEqual(0);
      expect(resources.cleanupResources).toEqual([path]);
      expect(failure.cleanupLease.released).toBe(false);
    } finally {
      retry.release();
      await pending;
      expect((await survivor).equals(Buffer.from("fixture bytes"))).toBe(true);
    }
    expect(admit).not.toHaveBeenCalled();
    expect(failure.cleanupLease.released).toBe(true);
    expect(failure.owner.handle.fd).toBe(-1);
    expect(resources.hasPending).toBe(false);
    expect(attempts).toHaveLength(4);
  },
);
