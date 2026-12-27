import { createHash } from "node:crypto";
import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { finished } from "node:stream/promises";
import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { createDeferred } from "../../fixtures/binarySession.js";
import { awaitAcknowledgement } from "../../fixtures/lifecycleAcknowledgement.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { InesArtifactReader } from "../../../src/artifacts/InesArtifactReader.js";
import { scanReader } from "../../../src/artifacts/inventory/scanReader.js";
import { hashStableRootArtifactHandle } from "../../../src/resources/StableRootArtifact.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { inesFixture } from "../../fixtures/ines.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { RetainedRegularFileCleanupFailure } from "../../../src/process/RegularFileRead.js";

import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import {
  artifactFileCompletion,
  artifactFilePrimaryFacts,
  ArtifactFileCleanupFailure,
  withArtifactFileHandle,
} from "../../../src/resources/ArtifactFileOperation.js";
import { readFileHandleRange } from "../../../src/filesystem/readFileHandleRange.js";
import { abortIfNeeded } from "../../../src/resources/StreamDigest.js";
import * as regularFile from "../../../src/filesystem/RegularFile.js";

const writeInes = async (bytes = inesFixture()) => {
  const root = await createTestTempDirectory("rea-ines-cancellation-");
  const path = join(root, "source.nes");
  await writeFile(path, bytes);
  return path;
};

const openInesReader = async (
  options: { readonly bytes?: Buffer; readonly owned?: boolean } = {},
) => {
  const path = await writeInes(options.bytes);
  const handle = await open(path, "r");
  const reader = new InesArtifactReader(
    path,
    { handle, initial: await handle.stat() },
    options.owned === true ? new OwnedFileHandle(handle) : undefined,
  );
  onTestFinished(async () => {
    try {
      await reader.close();
    } finally {
      vi.restoreAllMocks();
      if (handle.fd >= 0) await handle.close();
    }
  });
  return { handle, reader };
};

const listRegions = async (reader: InesArtifactReader) => {
  const entries = [];
  for await (const entry of reader.entries()) entries.push(entry);
  const [first] = entries;
  const last = entries.at(-1);
  if (first === undefined || last === undefined)
    throw new Error("Missing iNES region");
  return { first, last };
};

const readAll = async (stream: Readable) => {
  for await (const chunk of stream) expect(Buffer.isBuffer(chunk)).toBe(true);
};

const streamOutcome = (stream: Readable) =>
  finished(stream, { cleanup: true }).then(
    () => ({ kind: "success" }),
    (cause: unknown) => cause,
  );

const fileHandlePrototype = async (path: string): Promise<FileHandle> => {
  const sample = await open(path, "r");
  await sample.close();
  return Object.getPrototypeOf(sample) as FileHandle;
};

it.each(["close", "cancel"] as const)(
  "does not complete an iNES inventory after %s while paused",
  async (interruption) => {
    const { handle, reader } = await openInesReader();
    const controller = new AbortController();
    const entries = reader.entries(controller.signal)[Symbol.asyncIterator]();
    expect((await entries.next()).done).toBe(false);
    if (interruption === "close") await reader.close();
    else controller.abort();
    await expect(entries.next()).rejects.toMatchObject({
      reason: interruption === "close" ? "unavailable" : "cancelled",
    });
    if (interruption === "close")
      await expect(handle.stat()).resolves.toBeDefined();
  },
);

const cancelAfterNextStat = (
  handle: FileHandle,
  controller: AbortController,
  mutate?: () => Promise<void>,
) => {
  const original = handle.stat.bind(handle);
  const stat = vi
    .spyOn(handle, "stat")
    .mockImplementationOnce(async (...args) => {
      await mutate?.();
      const observed = await original(...args);
      controller.abort();
      return observed;
    });
  return () => stat.mockRestore();
};

it.each(["default", "caller-error", "failed-close"])(
  "preserves cancellation and descriptor ownership during %s admission",
  async (reasonKind) => {
    const path = await writeInes();
    const prototype = await fileHandlePrototype(path);
    const original = prototype.stat;
    const controller = new AbortController();
    let admitted: FileHandle | undefined;
    const cleanupFailure = new Error("descriptor close failed");
    const callerReason = new Error("caller stopped admission");
    let restoreClose = () => {};
    const stat = vi
      .spyOn(prototype, "stat")
      .mockImplementationOnce(async function (this: FileHandle, ...args) {
        admitted = this;
        const observed = await original.call(this, ...args);
        if (reasonKind === "failed-close") {
          const close = vi
            .spyOn(this, "close")
            .mockRejectedValueOnce(cleanupFailure);
          restoreClose = () => close.mockRestore();
        }
        controller.abort(
          reasonKind === "caller-error" ? callerReason : undefined,
        );
        return observed;
      });
    try {
      const result = parseBinaryTarget(path, { signal: controller.signal });
      if (reasonKind === "failed-close") {
        const failure = await result;
        if (failure.ok) throw new Error("Expected a retained cleanup failure");
        expect(failure.error.cleanupIncomplete).toBe(true);
        expect(failure.error.cause).toBeInstanceOf(
          RetainedRegularFileCleanupFailure,
        );
        const retained = failure.error
          .cause as RetainedRegularFileCleanupFailure;
        expect(retained.cleanupCause).toBe(cleanupFailure);
        expect(retained.outcome).toMatchObject({ kind: "failed" });
        await retained.cleanupLease.release();
        expect(failure.error.cleanupIncomplete).toBe(false);
      } else {
        const cancelled = await result;
        expect(cancelled).toMatchObject({
          ok: false,
          error: {
            _tag: "AnalysisCancelledError",
            operation: "resolve_binary_target",
          },
        });
        if (cancelled.ok) throw new Error("Expected cancellation");
        if (reasonKind === "caller-error")
          expect(cancelled.error.cause).toBe(callerReason);
      }
      if (admitted === undefined)
        throw new Error("Admission descriptor was not observed");
      await expect(admitted.stat()).rejects.toMatchObject({ code: "EBADF" });
    } finally {
      restoreClose();
      stat.mockRestore();
    }
  },
);

it.each(["read", "validation"])(
  "honors cancellation during a malformed root prefix %s",
  async (phase) => {
    const path = await writeInes(inesFixture().subarray(0, 20));
    const prototype = await fileHandlePrototype(path);
    const original = prototype.read;
    const controller = new AbortController();
    let admitted: FileHandle | undefined;
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    vi.spyOn(prototype, "read").mockImplementationOnce(async function (
      this: FileHandle,
      ...args
    ) {
      admitted = this;
      const observed = await original.call(this, ...args);
      if (phase === "read") controller.abort();
      else cancelAfterNextStat(this, controller);
      return observed;
    });
    await expect(
      inventoryArtifact(path, { signal: controller.signal }),
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(controller.signal.aborted).toBe(true);
    if (admitted === undefined)
      throw new Error("Prefix descriptor was not observed");
    await expect(admitted.stat()).rejects.toMatchObject({ code: "EBADF" });
  },
);

it("honors cancellation during malformed reader header validation", async () => {
  const { handle, reader } = await openInesReader({
    bytes: inesFixture().subarray(0, 20),
  });
  const controller = new AbortController();
  const original = handle.read.bind(handle);
  vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
    const observed = await original(...args);
    cancelAfterNextStat(handle, controller);
    return observed;
  });
  await expect(
    reader.entries(controller.signal)[Symbol.asyncIterator]().next(),
  ).rejects.toMatchObject({ reason: "cancelled" });
  expect(controller.signal.aborted).toBe(true);
});

it.each(["stream", "reconstruction"])(
  "does not complete %s after cancellation in the final region validation",
  async (operation) => {
    const bytes = inesFixture();
    const { handle, reader } = await openInesReader({ bytes });
    const { last } = await listRegions(reader);
    const controller = new AbortController();
    const original = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation(async (...args) => {
      const observed = await original(...args);
      const position = Number((args as readonly unknown[])[3]);
      if (
        observed.bytesRead > 0 &&
        position + observed.bytesRead === bytes.length
      )
        cancelAfterNextStat(handle, controller);
      return observed;
    });
    const complete = async () => {
      if (operation === "stream")
        return readAll(await reader.open(last, controller.signal));
      const { inesRegionScan } = await scanReader(
        reader,
        [reader],
        controller.signal,
      );
      if (inesRegionScan === undefined) throw new Error("Missing region scan");
      return reader.verifyReconstruction(
        createHash("sha256").update(bytes).digest("hex"),
        inesRegionScan,
        controller.signal,
      );
    };
    await expect(complete()).rejects.toMatchObject({ reason: "cancelled" });
    expect(controller.signal.aborted).toBe(true);
  },
);

it("does not publish a root digest cancelled during its final state check", async () => {
  const root = await createTestTempDirectory("rea-ines-cancel-hash-");
  const path = join(root, "source.nes");
  await writeFile(path, inesFixture());
  const handle = await open(path, "r");
  const initial = await handle.stat();
  const controller = new AbortController();
  const restore = cancelAfterNextStat(handle, controller);
  try {
    await expect(
      hashStableRootArtifactHandle(path, handle, initial, controller.signal),
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(controller.signal.aborted).toBe(true);
  } finally {
    restore();
    await handle.close();
  }
});

it.each([
  ["prefix", false],
  ["prefix", true],
  ["hash", false],
  ["hash", true],
] as const)(
  "cancels target %s validation with concurrent change=%s",
  async (phase, changed) => {
    const path = await writeInes();
    const prototype = await fileHandlePrototype(path);
    const original = prototype.read;
    const controller = new AbortController();
    let admitted: FileHandle | undefined;
    let restoreStat = () => {};
    const read = vi.spyOn(prototype, "read").mockImplementation(async function (
      this: FileHandle,
      ...args
    ) {
      const observed = await original.call(this, ...args);
      if (
        admitted === undefined &&
        (phase === "prefix" || observed.bytesRead === 0)
      ) {
        admitted = this;
        restoreStat = cancelAfterNextStat(
          this,
          controller,
          changed ? () => writeFile(path, "changed cartridge") : undefined,
        );
      }
      return observed;
    });
    try {
      expect(
        await parseBinaryTarget(path, { signal: controller.signal }),
      ).toMatchObject({ ok: false, error: { _tag: "AnalysisCancelledError" } });
      expect(controller.signal.aborted).toBe(true);
      if (admitted === undefined)
        throw new Error("Hash descriptor was not observed");
      await expect(admitted.stat()).rejects.toMatchObject({ code: "EBADF" });
    } finally {
      restoreStat();
      read.mockRestore();
    }
  },
);

it.each(
  (["header-read", "read", "stat"] as const).flatMap((phase) =>
    [false, true].map((sameReason) => [phase, sameReason] as const),
  ),
)(
  "preserves an iNES descriptor %s failure concurrent with cancellation (same reason=%s)",
  async (phase, sameReason) => {
    const { handle, reader } = await openInesReader();
    const controller = new AbortController();
    const physical = Object.assign(new Error("descriptor I/O failed"), {
      code: "EIO",
    });
    const fail = async () => {
      controller.abort(sameReason ? physical : "caller stopped");
      throw physical;
    };
    if (phase === "header-read") {
      vi.spyOn(handle, "read").mockImplementationOnce(fail);
      await expect(
        reader.entries(controller.signal)[Symbol.asyncIterator]().next(),
      ).rejects.toBe(physical);
      return;
    }
    const { first } = await listRegions(reader);
    if (phase === "stat") {
      vi.spyOn(handle, "stat").mockImplementationOnce(fail);
      await expect(reader.open(first, controller.signal)).rejects.toBe(
        physical,
      );
    } else {
      const stream = await reader.open(first, controller.signal);
      vi.spyOn(handle, "read").mockImplementationOnce(fail);
      await expect(readAll(stream)).rejects.toMatchObject({
        reason: "io",
        cause: physical,
      });
    }
  },
);

it("preserves the caller reason when a completed iNES read observes cancellation", async () => {
  const { handle, reader } = await openInesReader();
  const { first } = await listRegions(reader);
  const controller = new AbortController();
  const reason = { source: "caller" };
  const stream = await reader.open(first, controller.signal);
  const original = handle.read.bind(handle);
  vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    controller.abort(reason);
    return result;
  });
  await expect(readAll(stream)).rejects.toMatchObject({
    reason: "cancelled",
    cause: reason,
  });
});

it.each(["classification", "hash", "region"] as const)(
  "preserves physical failure and concurrent cancellation through %s inventory",
  async (phase) => {
    const path = await writeInes();
    const prototype = await fileHandlePrototype(path);
    const originalRead = prototype.read;
    const originalStat = prototype.stat;
    const controller = new AbortController();
    const physical = Object.assign(new Error("inventory descriptor failure"), {
      code: "EIO",
    });
    let afterRead = false;
    let statCount = 0;
    const read = vi.spyOn(prototype, "read").mockImplementation(async function (
      this: FileHandle,
      ...args
    ) {
      const arguments_: readonly unknown[] = args;
      const position = arguments_[3];
      if (
        phase === "region" &&
        afterRead &&
        (typeof position === "number" || typeof position === "bigint") &&
        Number(position) === 16
      ) {
        controller.abort("caller stopped");
        throw physical;
      }
      const value = await originalRead.call(this, ...args);
      afterRead = true;
      return value;
    });
    const stat = vi.spyOn(prototype, "stat").mockImplementation(async function (
      this: FileHandle,
      ...args
    ) {
      if (
        afterRead &&
        ++statCount ===
          (phase === "classification" ? 2 : phase === "hash" ? 3 : -1)
      ) {
        controller.abort("caller stopped");
        throw physical;
      }
      return originalStat.call(this, ...args);
    });
    try {
      const failure = await inventoryArtifact(path, {
        signal: controller.signal,
      }).catch((cause: unknown) => cause);
      expect(controller.signal.aborted).toBe(true);
      expect(failure).not.toMatchObject({ reason: "cancelled" });
      if (phase === "region")
        expect(failure).toMatchObject({ reason: "io", cause: physical });
      else expect(failure).toBe(physical);
    } finally {
      read.mockRestore();
      stat.mockRestore();
    }
  },
);

it.each([
  ["failed", false],
  ["failed", true],
  ["completed", false],
  ["completed", true],
] as const)(
  "retains the physical %s prefix outcome through late abort and final close (close fails=%s)",
  async (outcome, closeFails) => {
    const root = await createTestTempDirectory("rea-prefix-completion-");
    const path = join(root, "source.nes");
    const bytes = inesFixture();
    await writeFile(path, bytes);
    const handle = await open(path, "r");
    const resources = new ArtifactResourceScope();
    const controller = new AbortController();
    const physical = Object.assign(new Error("physical prefix EIO"), {
      code: "EIO",
    });
    const reason = outcome === "failed" ? physical : { phase: "prefix close" };
    const cleanupFailure = new Error("prefix close temporarily failed");
    const nativeClose = handle.close.bind(handle);
    const close = vi.spyOn(handle, "close").mockImplementationOnce(async () => {
      controller.abort(reason);
      if (closeFails) throw cleanupFailure;
      await nativeClose();
    });
    const read =
      outcome === "failed"
        ? vi.spyOn(handle, "read").mockImplementationOnce(async () => {
            controller.abort(physical);
            throw physical;
          })
        : undefined;
    try {
      const observed = await withArtifactFileHandle(
        path,
        handle,
        resources,
        controller.signal,
        (file) =>
          readFileHandleRange(file, 0, 16, () =>
            abortIfNeeded(controller.signal),
          ),
      ).catch((cause: unknown) => cause);
      if (outcome === "failed") {
        expect(artifactFilePrimaryFacts(observed).cause).toBe(physical);
        expect(artifactFileCompletion(observed)).toBeUndefined();
      } else {
        const completion = artifactFileCompletion(observed);
        expect(completion).toMatchObject({
          kind: "completed",
          value: bytes.subarray(0, 16),
        });
        expect(completion?.cancellation?.reason).toBe(reason);
      }
      expect(resources.hasPending).toBe(closeFails);
      if (closeFails) {
        expect(observed).toBeInstanceOf(ArtifactFileCleanupFailure);
        expect(resources.cleanupResources).toEqual([path]);
        expect(handle.fd).toBeGreaterThanOrEqual(0);
      }
      await resources.close();
      expect(handle.fd).toBe(-1);
      expect(resources.hasPending).toBe(false);
    } finally {
      read?.mockRestore();
      close.mockRestore();
      await resources.close();
      if (handle.fd >= 0) await handle.close();
    }
  },
);

it.each([
  ...[true, false].flatMap((owned) =>
    [false, true].flatMap((failed) =>
      (["read", "validation"] as const).flatMap((phase) =>
        [false, ...(owned && !failed ? [true] : [])].map((consumerEnds) => ({
          owned,
          failed,
          phase,
          consumerEnds,
          order: "close only" as const,
        })),
      ),
    ),
  ),
  ...(["read", "validation"] as const).flatMap((phase) =>
    (["close first", "caller first"] as const).map((order) => ({
      owned: true,
      failed: false,
      phase,
      consumerEnds: false,
      order,
    })),
  ),
])(
  "joins admitted iNES $phase before close (owned=$owned, failed=$failed, consumer ends=$consumerEnds, interruption=$order)",
  async ({ owned, failed, phase, consumerEnds, order }) => {
    const { handle, reader } = await openInesReader({ owned });
    const { first } = await listRegions(reader);
    const physical = Object.assign(new Error("held region read failed"), {
      code: "EIO",
    });
    const controller = new AbortController();
    const callerReason = new Error("caller stopped during region shutdown");
    const reached = createDeferred<void>();
    const gate = createDeferred<void>();
    onTestFinished(() => gate.resolve());
    const hold = async () => {
      reached.resolve();
      await gate.promise;
      if (failed) throw physical;
    };
    const originalRead = handle.read.bind(handle);
    const originalStat = handle.stat.bind(handle);
    let regionRead = false;
    let heldValidation = false;
    vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
      const result = await originalRead(...args);
      regionRead = true;
      if (phase === "read") await hold();
      return result;
    });
    vi.spyOn(handle, "stat").mockImplementation(async (...args) => {
      const result = await originalStat(...args);
      if (phase === "validation" && regionRead && !heldValidation) {
        heldValidation = true;
        await hold();
      }
      return result;
    });
    const stream = await reader.open(first, controller.signal);
    const completion = streamOutcome(stream);
    if (phase === "validation") stream.resume();
    else stream.read(0);
    await awaitAcknowledgement(
      reached.promise,
      completion,
      `iNES ${phase} boundary`,
    );
    if (consumerEnds) stream.destroy();
    let closed = false;
    if (order === "caller first") controller.abort(callerReason);
    const closing = reader.close().then(() => {
      closed = true;
    });
    if (order === "close first") controller.abort(callerReason);
    await setImmediate();
    expect(closed).toBe(false);
    await expect(handle.stat()).resolves.toBeDefined();
    gate.resolve();
    const outcome = await completion;
    await closing;
    if (!consumerEnds)
      expect(outcome).toMatchObject(
        failed
          ? { reason: "io", cause: physical }
          : order === "caller first"
            ? { reason: "cancelled", cause: callerReason }
            : { reason: "unavailable" },
      );
    expect(stream.closed).toBe(true);
    if (owned)
      await expect(handle.stat()).rejects.toMatchObject({ code: "EBADF" });
    else await expect(handle.stat()).resolves.toBeDefined();
  },
);

it.each(["unread", "buffered"] as const)(
  "retires an iNES %s stream while preserving its borrowed descriptor",
  async (phase) => {
    const { handle, reader } = await openInesReader();
    const { first } = await listRegions(reader);
    const stream = await reader.open(first);
    const completion = streamOutcome(stream);
    if (phase === "buffered") {
      const buffered = new Promise<void>((resolve) =>
        stream.once("readable", resolve),
      );
      stream.read(0);
      await awaitAcknowledgement(
        buffered,
        completion,
        "iNES buffered region bytes",
      );
      expect(stream.readableLength).toBe(16);
    }
    await reader.close();
    expect(stream.destroyed).toBe(true);
    expect(await completion).toMatchObject({ reason: "unavailable" });
    expect(stream.closed).toBe(true);
    await expect(handle.stat()).resolves.toBeDefined();
    await expect(reader.open(first)).rejects.toMatchObject({
      reason: "unavailable",
    });
  },
);

const twoMicrotasksLater = (action: () => void) =>
  queueMicrotask(() => queueMicrotask(action));

it.each(["close", "cancel"] as const)(
  "refuses a region when %s follows completed source validation",
  async (action) => {
    const { handle, reader } = await openInesReader();
    const { first } = await listRegions(reader);
    const controller = new AbortController();
    const reason = new Error("caller cancelled after source validation");
    let closing: Promise<void> | undefined;
    const original = regularFile.assertStableRegularFileIdentity;
    vi.spyOn(
      regularFile,
      "assertStableRegularFileIdentity",
    ).mockImplementationOnce(async (...args) => {
      await original(...args);
      twoMicrotasksLater(() => {
        if (action === "close") closing = reader.close();
        else controller.abort(reason);
      });
    });
    await expect(reader.open(first, controller.signal)).rejects.toMatchObject(
      action === "close"
        ? { reason: "unavailable" }
        : { reason: "cancelled", cause: reason },
    );
    await closing;
    await expect(handle.stat()).resolves.toBeDefined();
  },
);

it.each(["close", "cancel"] as const)(
  "preserves region EIO when %s precedes stream error forwarding",
  async (action) => {
    const { handle, reader } = await openInesReader({ owned: true });
    const { first } = await listRegions(reader);
    const controller = new AbortController();
    const physical = Object.assign(new Error("region descriptor read failed"), {
      code: "EIO",
    });
    const stream = await reader.open(first, controller.signal);
    vi.spyOn(handle, "read").mockImplementationOnce(async () => {
      twoMicrotasksLater(() => {
        if (action === "close") void reader.close();
        else controller.abort(physical);
      });
      throw physical;
    });
    const completed = streamOutcome(stream);
    stream.resume();
    expect(await completed).toMatchObject({ reason: "io", cause: physical });
    await reader.close();
    expect(handle.fd).toBe(-1);
  },
);
