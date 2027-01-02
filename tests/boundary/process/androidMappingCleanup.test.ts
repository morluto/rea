import { access, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { JadxSession } from "../../../src/android/JadxSession.js";
import { ProviderAdapterError } from "../../../src/domain/providerAdapterError.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { expectProviderLaunchCleanup } from "../../support/process/expectProviderLaunchCleanup.js";
import { createJadxProtocolFixture } from "../../fixtures/android/jadx.js";
import { interceptFileCloses } from "../../support/interceptFileCloses.js";

import { expectCancellationDuringRetry } from "../../fixtures/descriptorCloseFailure.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

type MappingClose = (owner: OwnedFileHandle) => Promise<void>;

const mappingCloseFailure = async (cleanupFailure?: () => boolean) => {
  const fixture = await createJadxProtocolFixture("normal", cleanupFailure);
  const mapping = join(dirname(fixture.apk), "mapping.txt");
  await writeFile(mapping, "example.Original -> fixture.Target:\n");
  const target = await parseBinaryTarget(fixture.apk);
  if (!target.ok) throw target.error;
  const warm = await fixture.provider.execute(target.value, {
    operation: "inspect_android_package",
    input: { path: fixture.apk },
  });
  if (!warm.ok) throw warm.error;
  expect(fixture.launches).toHaveLength(1);
  const identity = await stat(mapping);
  const cause = new Error(
    "controlled selected mapping descriptor close failure",
  );
  const attempts: OwnedFileHandle[] = [];
  let release: MappingClose = () => Promise.reject(cause);
  const close = interceptFileCloses(async ({ owner, close }) => {
    if (owner.handle.fd >= 0) {
      const observed = await owner.handle.stat();
      if (observed.dev === identity.dev && observed.ino === identity.ino) {
        attempts.push(owner);
        await release(owner);
      }
    }
    await close();
  });
  return {
    ...fixture,
    target: target.value,
    mapping,
    attempts,
    close,
    allowClose: (next: MappingClose = () => Promise.resolve()) => {
      release = next;
    },
  };
};

it("retries a retained mapping descriptor before a request without mapping can reuse the warm engine", async () => {
  const fixture = await mappingCloseFailure();
  const { apk, provider, target, mapping, launches } = fixture;
  const execute = vi.spyOn(JadxSession.prototype, "execute");
  try {
    const request = {
      operation: "inspect_android_class",
      input: { path: apk, class_name: "fixture.Target", mapping_path: mapping },
    } as const;
    const first = await provider.execute(target, request);
    if (first.ok)
      throw new Error("Expected the mapping descriptor close failure");
    expect(first.error).toBeInstanceOf(ProviderAdapterError);
    expect(first.error.cleanupIncomplete).toBe(true);
    const owner = fixture.attempts[0];
    if (owner === undefined) throw new Error("Missing retained mapping owner");
    expect(owner.handle.fd).toBeGreaterThanOrEqual(0);
    const originalCause = first.error.cause;
    const attempts = fixture.attempts.length;
    const blocked = await provider.execute(target, {
      operation: "inspect_android_package",
      input: { path: apk },
    });
    if (blocked.ok) throw new Error("Pending mapping cleanup must block reuse");
    expect(blocked.error).toBeInstanceOf(ProviderAdapterError);
    expect(blocked.error).toMatchObject({
      providerId: "jadx",
      operation: "inspect_android_package",
      cleanupIncomplete: true,
    });
    expect(fixture.attempts.length).toBeGreaterThan(attempts);
    expect(fixture.attempts.every((attempt) => attempt === owner)).toBe(true);
    expect(owner.handle.fd).toBeGreaterThanOrEqual(0);
    expect(first.error.cleanupIncomplete).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(launches).toHaveLength(1);
    const gate = phaseGate<OwnedFileHandle>();
    fixture.allowClose((retained) => gate.hold(retained));
    await expectCancellationDuringRetry(
      gate,
      (signal) => provider.execute(target, request, { signal }),
      (held) => {
        expect(held).toBe(owner);
        expect(held.handle.fd).toBeGreaterThanOrEqual(0);
        expect(first.error.cleanupIncomplete).toBe(true);
        expect(execute).not.toHaveBeenCalled();
      },
    );
    fixture.allowClose();
    const recovered = await provider.execute(target, {
      operation: "inspect_android_package",
      input: { path: apk },
    });
    if (!recovered.ok) throw recovered.error;
    expect(owner.handle.fd).toBe(-1);
    expect(first.error.cleanupIncomplete).toBe(false);
    expect(first.error.cause).toBe(originalCause);
    expect(blocked.error.cleanupIncomplete).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(launches).toHaveLength(1);
  } finally {
    fixture.allowClose();
    try {
      await provider.close();
      await expectProviderLaunchCleanup(launches);
    } finally {
      fixture.close.mockRestore();
      execute.mockRestore();
    }
  }
});

it.each([false, true])(
  "idle cleanup drains the mapping owner even when engine cleanup fails=%s",
  async (mixed) => {
    let engineCleanupFails = mixed;
    let engineCleanupAttempts = 0;
    let fixture: Awaited<ReturnType<typeof mappingCloseFailure>> | undefined;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fixture = await mappingCloseFailure(() => {
        engineCleanupAttempts++;
        return engineCleanupFails;
      });
      const { apk, provider, target, mapping, launches } = fixture;
      const failed = await provider.execute(target, {
        operation: "inspect_android_class",
        input: {
          path: apk,
          class_name: "fixture.Target",
          mapping_path: mapping,
        },
      });
      if (failed.ok) throw new Error("Expected retained mapping cleanup");
      expect(failed.error.cleanupIncomplete).toBe(true);
      const originalCause = failed.error.cause;
      const owner = fixture.attempts[0];
      if (owner === undefined)
        throw new Error("Missing retained mapping owner");
      expect(owner.handle.fd).toBeGreaterThanOrEqual(0);
      fixture.allowClose();
      vi.advanceTimersByTime(60_000);
      vi.useRealTimers();
      await expect
        .poll(() => ({
          fd: owner.handle.fd,
          cleanupIncomplete: failed.error.cleanupIncomplete,
        }))
        .toEqual({ fd: -1, cleanupIncomplete: false });
      expect(failed.error.cause).toBe(originalCause);
      expect(fixture.attempts.every((attempt) => attempt === owner)).toBe(true);
      expect(engineCleanupAttempts).toBeGreaterThan(0);
      expect(launches).toHaveLength(1);
      if (mixed) {
        const workspace = launches[0]?.cwd;
        if (workspace === undefined)
          throw new Error("Missing retained workspace");
        await expect(access(workspace)).resolves.toBeUndefined();
      } else {
        await expectProviderLaunchCleanup(launches);
      }
    } finally {
      vi.useRealTimers();
      engineCleanupFails = false;
      if (fixture !== undefined) {
        fixture.allowClose();
        try {
          await fixture.provider.close();
          await expectProviderLaunchCleanup(fixture.launches);
        } finally {
          fixture.close.mockRestore();
        }
      }
    }
  },
);
