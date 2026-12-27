import { createHash } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import * as regularFile from "../filesystem/RegularFile.js";
import { onTestFinished, expect, it, vi } from "vitest";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { ArtifactResourceScope } from "./ArtifactResourceScope.js";
import { ArtifactFileCleanupFailure } from "./ArtifactFileOperation.js";
import { withMachoTargetSource } from "./MachoTargetSource.js";

const observeDescriptor = (refuseClose = false) => {
  const open = regularFile.openRegularFile;
  let handle: regularFile.StableRegularFileDescriptor["handle"] | undefined;
  const spy = vi
    .spyOn(regularFile, "openRegularFile")
    .mockImplementationOnce(async (...args) => {
      const source = await open(...args);
      handle = source.handle;
      const close = vi.spyOn(handle, "close");
      if (refuseClose)
        close.mockRejectedValueOnce(new Error("controlled close failure"));
      return source;
    });
  onTestFinished(() => {
    spy.mockRestore();
  });
  return (attempts: number) => {
    expect(handle?.close).toHaveBeenCalledTimes(attempts);
    expect(handle?.fd).toBe(-1);
  };
};

const fixture = async () => {
  const bytes = Buffer.from("0123456789abcdef");
  const path = await createTestTempFile("rea-macho-source-", "image", bytes);
  const scope = new ArtifactResourceScope();
  onTestFinished(() => scope.close());
  return {
    scope,
    target: {
      path,
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
};

it("binds bounded reads and returned failures to the selected bytes", async () => {
  const { target: f, scope } = await fixture();
  const expectClosed = observeDescriptor();
  const value = await withMachoTargetSource(
    f,
    scope,
    undefined,
    async (source) => {
      expect(source.bytes).toBe(f.bytes.length);
      expect(Buffer.from(await source.readSlice(4, 8, 1, 4)).toString()).toBe(
        "5678",
      );
      await expect(source.readSlice(4, 8, 6, 3)).rejects.toMatchObject({
        reason: "malformed",
      });
      return { ok: false, error: "original failure" };
    },
  );
  expect(value).toEqual({ ok: false, error: "original failure" });
  expectClosed(1);
});

it("refuses wrong initial digest and a changed selected file even after a returned failure", async () => {
  const { target: f, scope } = await fixture();
  const run = vi.fn(async () => "must not run");
  await expect(
    withMachoTargetSource(
      { ...f, sha256: "0".repeat(64) },
      scope,
      undefined,
      run,
    ),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "admitted-identity",
  });
  expect(run).not.toHaveBeenCalled();
  await expect(
    withMachoTargetSource(f, scope, undefined, async () => {
      await writeFile(f.path, "changed");
      return { ok: false, error: "producer failure" };
    }),
  ).rejects.toMatchObject({
    reason: "integrity",
    completed: { ok: false, error: "producer failure" },
  });
});

it("refuses a path replacement during the producer callback", async () => {
  const { target: f, scope } = await fixture();
  await expect(
    withMachoTargetSource(f, scope, undefined, async () => {
      await rename(f.path, `${f.path}.original`);
      await writeFile(f.path, f.bytes);
      return "result";
    }),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "container-identity",
  });
});

it("keeps callback cancellation and retries the exact descriptor after close failure", async () => {
  const { target: f, scope } = await fixture();
  const abort = new AbortController();
  const reason = new Error("caller cancelled");
  const expectClosed = observeDescriptor(true);
  const failure = await withMachoTargetSource(
    f,
    scope,
    abort.signal,
    async (source) => {
      abort.abort(reason);
      await source.readSlice(0, f.bytes.length, 0, 1);
    },
  ).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ArtifactFileCleanupFailure);
  expect(scope.hasPending).toBe(true);
  expect(failure).toMatchObject({ reason: "cancelled" });
  await scope.retryCleanup();
  expect(scope.hasPending).toBe(false);
  expectClosed(2);
});

it("retains the completed producer failure when cancellation prevents final verification", async () => {
  const { target: f, scope } = await fixture();
  const abort = new AbortController();
  const reason = new Error("cancelled after producer result");
  const failure = await withMachoTargetSource(
    f,
    scope,
    abort.signal,
    async () => {
      abort.abort(reason);
      return { ok: false, error: "captured producer output" };
    },
  ).catch((cause: unknown) => cause);
  expect(failure).toMatchObject({
    reason: "cancelled",
    completed: { ok: false, error: "captured producer output" },
    cancellation: { reason },
  });
});

it("retains a returned producer failure when final descriptor close fails", async () => {
  const { target: f, scope } = await fixture();
  const expectClosed = observeDescriptor(true);
  const failure = await withMachoTargetSource(
    f,
    scope,
    undefined,
    async () => ({
      ok: false,
      error: "producer failure with captured output",
    }),
  ).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ArtifactFileCleanupFailure);
  expect(failure).toMatchObject({
    fileCleanupFailure: {
      outcome: {
        kind: "completed",
        value: { ok: false, error: "producer failure with captured output" },
      },
    },
  });
  expect(scope.hasPending).toBe(true);
  await scope.retryCleanup();
  expect(scope.hasPending).toBe(false);
  expectClosed(2);
});

it("rechecks source after a thrown producer failure and retains both failures", async () => {
  const { target: f, scope } = await fixture();
  const producerFailure = new Error("producer failure with captured output");
  await expect(
    withMachoTargetSource(f, scope, undefined, async () => {
      throw producerFailure;
    }),
  ).rejects.toBe(producerFailure);
  const failure = await withMachoTargetSource(f, scope, undefined, async () => {
    await writeFile(f.path, "changed");
    throw producerFailure;
  }).catch((cause: unknown) => cause);
  expect(failure).toMatchObject({
    reason: "integrity",
    outcome: { kind: "failed", cause: producerFailure },
    verificationCause: { reason: "integrity" },
  });
});

it("retains a thrown producer failure if cancellation prevents final verification", async () => {
  const { target: f, scope } = await fixture();
  const abort = new AbortController();
  const cancellation = new Error("cancelled after producer failure");
  const producerFailure = new Error("producer failure");
  const failure = await withMachoTargetSource(
    f,
    scope,
    abort.signal,
    async () => {
      abort.abort(cancellation);
      throw producerFailure;
    },
  ).catch((cause: unknown) => cause);
  expect(failure).toMatchObject({
    reason: "cancelled",
    outcome: { kind: "failed", cause: producerFailure },
    cancellation: { reason: cancellation },
  });
});
