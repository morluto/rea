import type { FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { open as openFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import * as regularFile from "../../../src/filesystem/RegularFile.js";
import { RegularFileAdmissionFailure } from "../../../src/filesystem/RegularFile.js";
import {
  hashStableFile,
  observeStableFile,
} from "../../../src/filesystem/StableFileHash.js";
import { LinuxHopperPublisher } from "../../../src/application/LinuxHopperPublisher.js";
import {
  RegularFileCancelled,
  RegularFileCleanupFailure,
} from "../../../src/filesystem/OwnedRegularFile.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import type { VerifiedLinuxHopperPackage } from "../../../src/application/LinuxHopperPublisher.js";

const hashInput = async (content = "owned bytes") => {
  const root = await createTestTempDirectory("rea-stable-hash-");
  const path = join(root, "input.bin");
  await writeFile(path, content);
  return path;
};

const nativeClose = OwnedFileHandle.prototype.close;

const observeOpen = (
  change: (
    descriptor: regularFile.StableRegularFileDescriptor,
  ) => void | Promise<void>,
) => {
  const nativeOpen = regularFile.openRegularFile;
  const opened: { handle?: FileHandle; size?: number } = {};
  const open = vi
    .spyOn(regularFile, "openRegularFile")
    .mockImplementationOnce(async (...args) => {
      const descriptor = await nativeOpen(...args);
      opened.handle = descriptor.handle;
      opened.size = descriptor.initial.size;
      await change(descriptor);
      return descriptor;
    });
  onTestFinished(async () => {
    open.mockRestore();
    if (opened.handle !== undefined && opened.handle.fd >= 0)
      await opened.handle.close();
  });
  return opened;
};

const closeUnavailable = new Error("close unavailable");

const denyClose = (onClose?: () => void) => {
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementationOnce(async () => {
      onClose?.();
      throw closeUnavailable;
    });
  onTestFinished(() => close.mockRestore());
};

const failedHash = async (
  path: string,
  {
    signal,
    onRetain,
  }: { signal?: AbortSignal; onRetain?: (() => void) | undefined } = {},
) => {
  const retained: OwnedFileHandle[] = [];
  onTestFinished(async () => {
    for (const owner of retained) await nativeClose.call(owner);
  });
  const failure = await hashStableFile(path, {
    ...(signal === undefined ? {} : { signal }),
    retainFailedClose: (owner) => {
      retained.push(owner);
      onRetain?.();
    },
  }).then(
    () => {
      throw new Error("Expected the hash to fail");
    },
    (cause: unknown) => cause,
  );
  return { failure, retained };
};

const cleanupFailure = (failure: unknown) => {
  if (failure instanceof RegularFileCleanupFailure) return failure;
  throw new Error("Expected a typed hash cleanup failure", { cause: failure });
};

it("rejects a real extent change after admission instead of replacing its baseline", async () => {
  const path = await hashInput("admitted extent");
  const opened = observeOpen(() =>
    writeFile(path, "a different and longer extent after admission"),
  );
  const { failure, retained } = await failedHash(path);
  expect(failure).toMatchObject({
    _tag: "StableFileHashFailure",
    cause: expect.any(regularFile.RegularFileChangedError),
  });
  expect(opened.size).toBe("admitted extent".length);
  expect(opened.handle?.fd).toBe(-1);
  expect(retained).toEqual([]);
});

it("classifies a selected name removed at final validation as a changed file and closes its descriptor", async () => {
  const path = await hashInput("admitted bytes");
  const opened = observeOpen(({ handle }) => {
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation(async (...args) => {
      const result = await read(...args);
      if (result.bytesRead === 0) await unlink(path);
      return result;
    });
  });
  const { failure, retained } = await failedHash(path);
  expect(failure).toMatchObject({
    _tag: "StableFileHashFailure",
    cause: {
      name: "RegularFileChangedError",
      code: "ESTALE",
      cause: { code: "ENOENT" },
    },
  });
  expect(opened.handle?.fd).toBe(-1);
  expect(retained).toEqual([]);
});

it("captures a two-byte prefix across short reads and buffer reuse", async () => {
  const content = "#!rest-of-file";
  const path = await hashInput(content);
  const opened = observeOpen(({ handle }) => {
    const positional: {
      read(
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ): Promise<{ bytesRead: number; buffer: Buffer }>;
    } = handle;
    const read = positional.read.bind(handle);
    vi.spyOn(positional, "read").mockImplementation(
      (buffer, offset, length, position) =>
        read(
          buffer,
          offset,
          position === 0 ? Math.min(length, 1) : length,
          position,
        ),
    );
  });
  const retainFailedClose = vi.fn();
  expect(await observeStableFile(path, { retainFailedClose })).toMatchObject({
    sha256: createHash("sha256").update(content).digest("hex"),
    bytes: content.length,
    prefix: Buffer.from("#!"),
  });
  expect(opened.handle?.fd).toBe(-1);
  expect(retainFailedClose).not.toHaveBeenCalled();
});

it.each([
  { cancelled: "never", reason: undefined },
  { cancelled: "during the close", reason: null },
  { cancelled: "during the close", reason: new Error("caller stopped") },
  { cancelled: "during retention", reason: "after the failed close" },
])(
  "keeps a completed digest and its owner when the close fails (cancelled $cancelled)",
  async ({ cancelled, reason }) => {
    const path = await hashInput();
    const controller = new AbortController();
    denyClose(() => {
      if (cancelled === "during the close") controller.abort(reason);
    });
    const { failure, retained } = await failedHash(path, {
      signal: controller.signal,
      onRetain: () => {
        if (cancelled === "during retention") controller.abort(reason);
      },
    });
    const cleanup = cleanupFailure(failure);
    expect(cleanup.outcome).toMatchObject({
      kind: "completed",
      value: { bytes: 11 },
    });
    expect(cleanup.cleanupCause).toBe(closeUnavailable);
    expect(cleanup.retention).toEqual({ kind: "callback_returned" });
    if (cancelled === "during the close")
      expect(cleanup.completionCancellation?.reason).toBe(reason);
    else expect(cleanup.completionCancellation).toBeUndefined();
    expect(retained).toEqual([cleanup.owner]);
    expect(cleanup.owner.handle.fd).toBeGreaterThanOrEqual(0);
    await cleanup.owner.close();
    expect(cleanup.owner.handle.fd).toBe(-1);
  },
);

it.each([new Error("injected stat failure"), undefined])(
  "keeps a thrown %s primary beside the failed close",
  async (primary) => {
    const path = await hashInput();
    const controller = new AbortController();
    observeOpen(({ handle }) => {
      vi.spyOn(handle, "stat").mockImplementationOnce(async () => {
        controller.abort(primary);
        throw primary;
      });
    });
    denyClose();
    const { failure, retained } = await failedHash(path, {
      signal: controller.signal,
    });
    const cleanup = cleanupFailure(failure);
    expect(cleanup.outcome).toEqual({ kind: "failed", cause: primary });
    expect(cleanup.cause).toBeInstanceOf(AggregateError);
    expect((cleanup.cause as AggregateError).errors).toEqual([
      primary,
      closeUnavailable,
    ]);
    expect(retained).toEqual([cleanup.owner]);
  },
);

it("retains a completed digest when cancellation follows successful close", async () => {
  const path = await hashInput();
  const controller = new AbortController();
  const reason = new Error("caller cancelled during close");
  let observed: OwnedFileHandle | undefined;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedFileHandle) {
      observed = this;
      await nativeClose.call(this);
      controller.abort(reason);
    });
  onTestFinished(() => close.mockRestore());
  const { failure, retained } = await failedHash(path, {
    signal: controller.signal,
  });
  if (!(failure instanceof RegularFileCancelled))
    throw new Error("Expected completed file observations under cancellation");
  expect(failure.path).toBe(path);
  expect(failure.reason).toBe(reason);
  expect(failure.owner).toBe(observed);
  expect(failure.outcome).toEqual({
    kind: "completed",
    value: {
      bytes: 11,
      sha256: createHash("sha256").update("owned bytes").digest("hex"),
    },
  });
  expect(observed?.handle.fd).toBe(-1);
  expect(retained).toEqual([]);
});

it("adopts a descriptor from an admission failure and preserves both causes", async () => {
  const path = await hashInput();
  const owner = new OwnedFileHandle(await openFile(path, "r"));
  const primary = new Error("injected file admission failure");
  const open = vi
    .spyOn(regularFile, "openRegularFile")
    .mockRejectedValueOnce(
      new RegularFileAdmissionFailure(path, primary, closeUnavailable, owner),
    );
  onTestFinished(() => open.mockRestore());
  const { failure, retained } = await failedHash(path);
  const cleanup = cleanupFailure(failure);
  expect(cleanup.outcome).toEqual({ kind: "failed", cause: primary });
  expect(cleanup.cleanupCause).toBe(closeUnavailable);
  expect(cleanup.retention).toEqual({ kind: "callback_returned" });
  expect((cleanup.cause as AggregateError).errors).toEqual([
    primary,
    closeUnavailable,
  ]);
  expect(retained).toEqual([owner]);
});

it("tags a physical hash failure without inferring cancellation from a later signal", async () => {
  const path = await hashInput();
  const controller = new AbortController();
  const primary = Object.assign(new Error("injected digest read failure"), {
    code: "EIO",
  });
  observeOpen(({ handle }) => {
    vi.spyOn(handle, "read").mockRejectedValueOnce(primary);
  });
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedFileHandle) {
      await nativeClose.call(this);
      controller.abort(primary);
    });
  onTestFinished(() => close.mockRestore());
  const { failure, retained } = await failedHash(path, {
    signal: controller.signal,
  });
  expect(failure).toMatchObject({ _tag: "StableFileHashFailure" });
  expect((failure as Error).cause).toBe(primary);
  expect(retained).toEqual([]);
});

const primaryOf = (failure: unknown, retained: readonly OwnedFileHandle[]) => {
  if (retained.length === 0) return failure;
  const { outcome } = cleanupFailure(failure);
  if (outcome.kind !== "failed") throw new Error("Expected a failed read");
  return outcome.cause;
};

it.each([false, true])(
  "preserves premature EOF with same-read cancellation and failed close=%s",
  async (failClose) => {
    const path = await hashInput();
    const controller = new AbortController();
    observeOpen(({ handle }) => {
      vi.spyOn(handle, "read").mockImplementationOnce(async () => {
        controller.abort("cancelled at EOF");
        return { bytesRead: 0, buffer: Buffer.alloc(0) };
      });
    });
    if (failClose) denyClose();
    const { failure, retained } = await failedHash(path, {
      signal: controller.signal,
    });
    expect(retained).toHaveLength(failClose ? 1 : 0);
    const changed = expect.any(regularFile.RegularFileChangedError);
    if (failClose) expect(primaryOf(failure, retained)).toEqual(changed);
    else
      expect(failure).toMatchObject({
        _tag: "StableFileHashFailure",
        cause: changed,
      });
  },
);

it.each([
  { reason: null, failClose: false },
  { reason: null, failClose: true },
  { reason: "caller stopped", failClose: false },
  { reason: new Error("caller stopped"), failClose: true },
])(
  "retains the exact read checkpoint reason with failed close=$failClose ($reason)",
  async ({ reason, failClose }) => {
    const path = await hashInput();
    const controller = new AbortController();
    const opened = observeOpen(({ handle }) => {
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        controller.abort(reason);
        return result;
      });
    });
    if (failClose) denyClose();
    const { failure, retained } = await failedHash(path, {
      signal: controller.signal,
    });
    expect(retained).toHaveLength(failClose ? 1 : 0);
    const primary = primaryOf(failure, retained);
    if (!(primary instanceof regularFile.RegularFileOperationCancelled))
      throw new Error("Expected a cancelled read", { cause: primary });
    expect(primary.reason).toBe(reason);
    if (failClose) expect(retained[0]?.handle).toBe(opened.handle);
    else expect(opened.handle?.fd).toBe(-1);
  },
);

it("retries a publisher-owned launcher hash close before returning its digest", async () => {
  const root = await createTestTempDirectory("rea-publisher-hash-owner-");
  const path = join(root, "launcher");
  await writeFile(path, "fixture launcher bytes");
  const publisher = new LinuxHopperPublisher({}, async () => undefined);
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockRejectedValueOnce(new Error("fixture launcher close failure"));
  try {
    await expect(publisher.hashLauncher(path)).resolves.toMatch(
      /^[a-f0-9]{64}$/u,
    );
    expect(close).toHaveBeenCalledTimes(2);
    close.mockRestore();
    await publisher.close();
  } finally {
    close.mockRestore();
    await publisher.close();
  }
});

it("retries pending cleanup before acquiring a publisher temporary root", async () => {
  const root = await createTestTempDirectory("rea-publisher-admission-");
  const path = join(root, "launcher");
  const launcherBytes = "fixture launcher bytes";
  await writeFile(path, launcherBytes);
  const publisher = new LinuxHopperPublisher(
    { ...process.env, XDG_CACHE_HOME: join(root, "cache") },
    async () => undefined,
  );
  const originalClose = OwnedFileHandle.prototype.close;
  const closeOwners: OwnedFileHandle[] = [];
  let allowClose = false;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      closeOwners.push(this);
      if (!allowClose) throw new Error("fixture close remains unavailable");
      return originalClose.call(this);
    });
  const createRoot = vi.spyOn(PrivateRuntimeRoot, "create");
  try {
    await expect(publisher.hashLauncher(path)).rejects.toMatchObject({
      reason: "cleanup_failed",
    });
    const retainedOwner = closeOwners[0];
    if (retainedOwner === undefined)
      throw new Error("Expected a retained launcher descriptor");
    const attemptsBeforeAdmission = closeOwners.length;
    await expect(
      publisher.retainVerifiedArchive({} as VerifiedLinuxHopperPackage, path),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        reason: "cleanup_failed",
        cause: { cleanup: { resources: [path] } },
      },
    });
    expect(createRoot).not.toHaveBeenCalled();
    expect(closeOwners.length).toBeGreaterThan(attemptsBeforeAdmission);
    expect(closeOwners.every((owner) => owner === retainedOwner)).toBe(true);

    const attemptsBeforeRecovery = closeOwners.length;
    allowClose = true;
    await expect(publisher.hashLauncher(path)).resolves.toBe(
      createHash("sha256").update(launcherBytes).digest("hex"),
    );
    const recoveryOwners = closeOwners.slice(attemptsBeforeRecovery);
    expect(recoveryOwners[0]).toBe(retainedOwner);
    expect(recoveryOwners.some((owner) => owner !== retainedOwner)).toBe(true);
    expect(closeOwners.every((owner) => owner.handle.fd === -1)).toBe(true);
    expect(createRoot).not.toHaveBeenCalled();
    const attemptsAfterRecovery = closeOwners.length;
    await publisher.close();
    expect(closeOwners).toHaveLength(attemptsAfterRecovery);
  } finally {
    close.mockRestore();
    createRoot.mockRestore();
    await publisher.close();
  }
});

it.each(["physical", "completed"] as const)(
  "preserves the publisher's %s hash outcome after cancellation and a successful close retry",
  async (outcome) => {
    const root = await createTestTempDirectory(
      "rea-publisher-hash-retry-cancel-",
    );
    const path = join(root, "launcher");
    await writeFile(path, "launcher bytes");
    const controller = new AbortController();
    const primary = new Error("injected publisher read failure");
    const reason = null;
    const nativeOpen = regularFile.openRegularFile;
    const open = vi
      .spyOn(regularFile, "openRegularFile")
      .mockImplementation(async (selected, options) => {
        const descriptor = await nativeOpen(selected, options);
        const { handle } = descriptor;
        if (outcome === "physical")
          vi.spyOn(handle, "read").mockRejectedValueOnce(primary);
        return descriptor;
      });
    let ownerSeen: OwnedFileHandle | undefined;
    let attempts = 0;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        ownerSeen = this;
        attempts++;
        if (attempts === 1) {
          controller.abort(reason);
          throw new Error("first close unavailable");
        }
        await nativeClose.call(this);
      });
    const publisher = new LinuxHopperPublisher(
      { XDG_CACHE_HOME: join(root, "cache") },
      async () => undefined,
    );
    try {
      const result = await publisher.inspectLauncher(path, controller.signal);
      if (result.ok) throw new Error("Injected hash outcome passed");
      expect(result.error.reason).toBe(
        outcome === "physical" ? "verification_unavailable" : "cancelled",
      );
      if (outcome === "physical")
        expect(result.error.cause).toMatchObject({
          _tag: "StableFileHashFailure",
          cause: primary,
        });
      else expect(result.error.cause).toBe(reason);
      expect(attempts).toBe(2);
      expect(ownerSeen?.handle.fd).toBe(-1);
    } finally {
      open.mockRestore();
      close.mockRestore();
      await publisher.close();
      if (ownerSeen !== undefined && ownerSeen.handle.fd >= 0)
        await nativeClose.call(ownerSeen);
    }
  },
);
