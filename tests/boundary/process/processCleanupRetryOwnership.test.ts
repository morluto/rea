import { rm, stat } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { phaseGate } from "../../support/lifecycleHarness.js";

import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { ProcessCaptureError } from "../../../src/process/capture/ProcessCaptureError.js";
import {
  ProcessCaptureResourceScope,
  resolveProcessResult,
  type ProcessCaptureCleanupHost,
  type ProcessCaptureResourceCleanupOptions,
} from "../../../src/process/capture/ProcessCaptureLifecycle.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const cleanupOptions = (
  temporaryRoot: string,
  removeTemporaryRoot: (path: string) => Promise<void>,
): ProcessCaptureResourceCleanupOptions => {
  const host: ProcessCaptureCleanupHost = {
    platform: process.platform,
    cleanupProcessGroup: async () => ({ cleaned: true, signaled: false }),
    removeTemporaryRoot,
  };
  return {
    timers: new Set(),
    terminal: undefined,
    renderer: undefined,
    runId: "cleanup-retry-boundary",
    temporaryRoot,
    host,
  };
};

const createRoot = (): Promise<string> =>
  createTestTempDirectory("rea-process-cleanup-retry-");

const expectRemoved = (root: string) =>
  expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });

const deniedRelease = async () => {
  const scope = new ProcessCaptureResourceScope();
  const root = await createRoot();
  const removal = { denied: true, attempts: 0 };
  const release = await scope.release(
    cleanupOptions(root, async (path) => {
      removal.attempts += 1;
      if (removal.denied) throw new Error("controlled root removal denial");
      await rm(path, { recursive: true });
    }),
  );
  onTestFinished(async () => {
    removal.denied = false;
    await scope.close();
  });
  return { scope, root, removal, release };
};

const captureError = async (
  operation: () => unknown,
): Promise<ProcessCaptureError> => {
  const cause: unknown = await Promise.resolve()
    .then(operation)
    .then(
      () => new Error("Expected process capture failure"),
      (cause: unknown) => cause,
    );
  if (cause instanceof ProcessCaptureError) return cause;
  throw cause;
};

it("resolves the origin and finalization copy after the exact root retry", async () => {
  const { scope, root, removal, release } = await deniedRelease();
  const primaryCause = new Error("capture failed before root cleanup");
  const primary = new ProcessCaptureError("capture failed", {
    cause: primaryCause,
    reason: "cleanup_incomplete",
    cleanup: {
      reason: "temporary root removal failed",
      resources: ["temporary_root"],
    },
  });
  if (release.cleanupLease === undefined)
    throw new Error("Expected the failed root's exact cleanup lease");
  release.cleanupLease.bindCleanupError(primary);
  const reported = await captureError(() =>
    resolveProcessResult(undefined, primary, release),
  );
  const historicalReport = reported.cleanupReport;
  const failedRoot = {
    state: "failed",
    reason: "controlled root removal denial",
  };
  expect(reported).not.toBe(primary);
  expect(primary.cleanupIncomplete).toBe(true);
  expect(reported.cleanupIncomplete).toBe(true);
  expect(projectAnalysisError(reported).code).toBe("cleanup_incomplete");
  expect(reported.cause).toBe(primaryCause);
  expect(historicalReport?.temporary_root).toEqual(failedRoot);

  removal.denied = false;
  await scope.retryCleanup();
  await scope.close();

  expect(primary.cleanupIncomplete).toBe(false);
  expect(reported.cleanupIncomplete).toBe(false);
  expect(projectAnalysisError(reported).code).not.toBe("cleanup_incomplete");
  expect(reported.cause).toBe(primaryCause);
  expect(reported.cleanupReport).toBe(historicalReport);
  expect(reported.cleanupReport?.temporary_root).toEqual(failedRoot);
  await expectRemoved(root);
});

it("keeps mixed root errors and retry aggregates bound to only unresolved roots", async () => {
  const scope = new ProcessCaptureResourceScope();
  const roots = [await createRoot(), await createRoot()] as const;
  const denied = new Set(roots);
  const outcomes = new Map<string, Awaited<ReturnType<typeof scope.release>>>();

  try {
    for (const root of roots) {
      outcomes.set(
        root,
        await scope.release(
          cleanupOptions(root, async (path) => {
            if (denied.has(path))
              throw new Error(`controlled removal denial: ${path}`);
            await rm(path, { recursive: true });
          }),
        ),
      );
    }
    const firstOutcome = outcomes.get(roots[0]);
    const secondOutcome = outcomes.get(roots[1]);
    if (firstOutcome === undefined || secondOutcome === undefined)
      throw new Error("Expected both retained cleanup outcomes");
    const first = await captureError(() =>
      resolveProcessResult(
        undefined,
        new ProcessCaptureError("first primary failure"),
        firstOutcome,
      ),
    );
    const second = await captureError(() =>
      resolveProcessResult(
        undefined,
        new ProcessCaptureError("second primary failure"),
        secondOutcome,
      ),
    );
    expect(first.cleanupIncomplete).toBe(true);
    expect(second.cleanupIncomplete).toBe(true);

    const bothUnresolved = await captureError(() => scope.retryCleanup());
    expect(bothUnresolved.cleanupIncomplete).toBe(true);
    expect(bothUnresolved.cause).toBeInstanceOf(AggregateError);
    if (!(bothUnresolved.cause instanceof AggregateError))
      throw new Error("Expected retained child retry failures");
    expect(bothUnresolved.cause.errors).toHaveLength(2);

    denied.delete(roots[0]);
    const retryFailure = await captureError(() => scope.retryCleanup());
    expect(first.cleanupIncomplete).toBe(false);
    expect(second.cleanupIncomplete).toBe(true);
    expect(bothUnresolved.cleanupIncomplete).toBe(true);
    expect(retryFailure.cleanupIncomplete).toBe(true);
    expect(retryFailure.cleanupResources).toEqual([roots[1]]);

    denied.clear();
    await scope.retryCleanup();
    await scope.close();
    expect(second.cleanupIncomplete).toBe(false);
    expect(retryFailure.cleanupIncomplete).toBe(false);
    expect(bothUnresolved.cleanupIncomplete).toBe(false);
    expect(first.cleanupReport?.temporary_root.state).toBe("failed");
    expect(second.cleanupReport?.temporary_root.state).toBe("failed");
    for (const root of roots) await expectRemoved(root);
  } finally {
    denied.clear();
    await scope.close();
  }
});

it("joins an already-started release when shutdown begins", async () => {
  const scope = new ProcessCaptureResourceScope();
  const root = await createRoot();
  const resourceRelease = phaseGate();
  let attempts = 0;
  const releasing = scope.release(
    cleanupOptions(root, async (path) => {
      attempts += 1;
      await resourceRelease.hold();
      await rm(path, { recursive: true });
    }),
  );
  let closed = false;
  let closing: Promise<void> | undefined;
  try {
    await resourceRelease.reached(releasing, "resource release");
    closing = scope.close().then(() => {
      closed = true;
    });
    await setImmediate();
    expect(closed).toBe(false);
    await expect(stat(root)).resolves.toBeDefined();
  } finally {
    resourceRelease.release();
    await Promise.allSettled([releasing, ...(closing ? [closing] : [])]);
    await scope.close();
  }
  await releasing;
  await closing;
  expect(attempts).toBe(1);
  expect(closed).toBe(true);
  await expectRemoved(root);
});

it("binds a historical failed report after its owner already retried", async () => {
  const { scope, root, removal, release } = await deniedRelease();
  removal.denied = false;
  await scope.retryCleanup();
  await scope.close();

  const reported = await captureError(() =>
    resolveProcessResult(
      undefined,
      new ProcessCaptureError("primary failure after release"),
      release,
    ),
  );
  expect(reported.cleanupIncomplete).toBe(false);
  expect(projectAnalysisError(reported).code).not.toBe("cleanup_incomplete");
  expect(reported.cleanupReport?.temporary_root).toMatchObject({
    state: "failed",
  });
  await expectRemoved(root);
});

it("blocks scope admission on owner-bound retry failure and resumes after release", async () => {
  const { scope, root, removal, release } = await deniedRelease();
  const origin = await captureError(() =>
    resolveProcessResult(
      undefined,
      new ProcessCaptureError("primary failure"),
      release,
    ),
  );
  const admit = vi.fn(async () => "admitted after cleanup");
  const retryFailure = await captureError(() => scope.run(admit));
  expect(admit).not.toHaveBeenCalled();
  expect(retryFailure.cleanupIncomplete).toBe(true);
  expect(retryFailure.cleanupResources).toEqual([root]);
  expect(origin.cleanupIncomplete).toBe(true);

  removal.denied = false;
  await expect(scope.run(admit)).resolves.toBe("admitted after cleanup");
  await scope.close();
  expect(origin.cleanupIncomplete).toBe(false);
  expect(retryFailure.cleanupIncomplete).toBe(false);
  await expectRemoved(root);
});

it("keeps historical report edits separate from cleanup authority", async () => {
  const { scope, root, removal, release } = await deniedRelease();
  Reflect.set(release.report.temporary_root, "state", "cleaned");
  await captureError(() => scope.retryCleanup());
  expect(removal.attempts).toBe(2);
  expect(release.cleanupLease?.released).toBe(false);
  await expect(stat(root)).resolves.toBeDefined();
  removal.denied = false;
  await scope.close();
  expect(removal.attempts).toBe(3);
  await expectRemoved(root);
});
