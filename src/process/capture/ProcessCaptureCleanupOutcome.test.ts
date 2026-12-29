import { assert, expect, it } from "vitest";
import { emptyProcessCapture } from "../../domain/process/processCapture.fixture.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "../../domain/analysisErrorProjectionSchema.js";
import { ProcessCaptureError } from "./ProcessCaptureError.js";
import {
  PROCESS_CAPTURE_CLEANUP_INTERVENTION_UNKNOWN,
  ProcessCaptureResourceScope,
  resolveProcessResult,
  createProcessCaptureObservationBuffer,
  type ProcessCaptureCleanupOutcome,
  type PendingProcessCapture,
} from "./ProcessCaptureLifecycle.js";

const pendingCapture = (): PendingProcessCapture => {
  const { cleanup, ...capture } = emptyProcessCapture();
  void cleanup;
  return capture;
};

const observedCleanup = (signaled: boolean, rendererFailure?: () => boolean) =>
  new ProcessCaptureResourceScope().release({
    timers: new Set(),
    terminal: { pid: 321 },
    renderer:
      rendererFailure === undefined
        ? undefined
        : {
            dispose: async () => {
              if (rendererFailure()) throw new Error("renderer cleanup denied");
            },
          },
    runId: "cleanup-facts-fixture",
    temporaryRoot: "/fixture/root",
    host: {
      platform: "linux",
      cleanupProcessGroup: async () => ({ cleaned: true, signaled }),
      removeTemporaryRoot: async () => undefined,
    },
  });

const failedCapture = (...args: Parameters<typeof resolveProcessResult>) => {
  try {
    resolveProcessResult(...args);
  } catch (cause) {
    assert.instanceOf(cause, ProcessCaptureError);
    return cause;
  }
  throw new Error("Expected capture failure");
};

const terminalObservations = (data?: string) =>
  createProcessCaptureObservationBuffer({
    frames: data === undefined ? [] : [{ sequence: 0, at_ms: 0, data }],
    interactions: [],
    samples: [],
    eventJournal: [],
    before: undefined,
  });

const intervention = PROCESS_CAPTURE_CLEANUP_INTERVENTION_UNKNOWN;

it.each(["capture", "observations"] as const)(
  "retains a producer's known signal after failed cleanup in %s",
  async (shape) => {
    let recovered = false;
    const cleanup = await new ProcessCaptureResourceScope().release({
      timers: new Set(),
      terminal: { pid: 321 },
      renderer: undefined,
      runId: "failed-cleanup-signal-fixture",
      temporaryRoot: "/fixture/root",
      host: {
        platform: "linux",
        cleanupProcessGroup: async () =>
          recovered
            ? { cleaned: true, signaled: false }
            : {
                cleaned: false,
                signaled: true,
                reason: "post-signal verification failed",
              },
        removeTemporaryRoot: async () => undefined,
      },
    });
    const observations = terminalObservations();
    const failure = new Error("original terminal failure");
    try {
      const cause = failedCapture(
        shape === "capture" ? pendingCapture() : undefined,
        failure,
        cleanup,
        shape === "observations" ? observations : undefined,
      );
      expect(cause.cause).toBe(failure);
      expect(cause.cleanupIncomplete).toBe(true);
      expect(cause.cleanupReport?.owned_process_group).toEqual({
        state: "unverified",
        reason: "post-signal verification failed",
      });
      const partial = cause.partialObservation;
      if (partial === undefined)
        throw new Error("Expected partial observations");
      const facts =
        "capture" in partial ? partial.capture : partial.observations;
      expect(facts.residual_unknowns ?? []).toContainEqual(intervention);
      expect(
        analysisErrorProjectionSchema.parse(projectAnalysisError(cause)),
      ).toMatchObject({
        details: {
          partial_observation: {
            execution_failure: failure.message,
            [shape]: {
              residual_unknowns: expect.arrayContaining([intervention]),
            },
          },
        },
      });
      if ("capture" in partial)
        expect(partial.capture.settlement.cleanup_outcome).toBe("failed");
      const historical = structuredClone(partial);
      recovered = true;
      await cleanup.cleanupLease?.release();
      expect(cause.cleanupIncomplete).toBe(false);
      expect(cause.partialObservation).toStrictEqual(historical);
    } finally {
      recovered = true;
      await cleanup.cleanupLease?.release();
    }
  },
);

it("reports cleanup intervention even when settlement had already quiesced", async () => {
  const cleanup = await observedCleanup(true);
  const capture = resolveProcessResult(pendingCapture(), undefined, cleanup);
  expect(capture.settlement).toMatchObject({
    state: "quiesced",
    cleanup_outcome: "cleaned",
  });
  expect(capture.residual_unknowns).toContainEqual(intervention);
  expect(capture.cleanup.owned_process_group).toBe("verified");
});

it("keeps non-signaling cleanup distinct from intervention", async () => {
  const cleanup = await observedCleanup(false);
  const capture = resolveProcessResult(pendingCapture(), undefined, cleanup);
  expect(capture.settlement.cleanup_outcome).toBe("not_required");
  expect(capture.residual_unknowns).not.toContainEqual(intervention);
});

it("updates a validated capture once and does not duplicate intervention facts", async () => {
  const cleanup = await observedCleanup(true);
  const capture = resolveProcessResult(
    emptyProcessCapture(),
    undefined,
    cleanup,
  );
  expect(capture.settlement.cleanup_outcome).toBe("cleaned");
  const repeated = resolveProcessResult(capture, undefined, cleanup);
  expect(repeated.residual_unknowns).toEqual(capture.residual_unknowns);
  expect(
    repeated.residual_unknowns.filter(
      (unknown) =>
        unknown.scope === intervention.scope &&
        unknown.reason === intervention.reason,
    ),
  ).toHaveLength(1);
});

it("retains intervention in partial facts without replacing the execution failure", async () => {
  const cleanup = await observedCleanup(true);
  const failure = new Error("final snapshot failed");
  const cause = failedCapture(pendingCapture(), failure, cleanup);
  expect(cause.cause).toBe(failure);
  expect(cause.cleanupIncomplete).toBe(false);
  expect(cause.partialObservation).toMatchObject({
    execution_failure: failure.message,
    capture: {
      settlement: { cleanup_outcome: "cleaned" },
      residual_unknowns: expect.arrayContaining([intervention]),
    },
  });
});

it("keeps failed cleanup authoritative while retaining its known intervention", async () => {
  let rendererFails = true;
  const cleanup = await observedCleanup(true, () => rendererFails);
  try {
    const cause = failedCapture(pendingCapture(), undefined, cleanup);
    expect(cause.cleanupIncomplete).toBe(true);
    expect(cause.partialObservation).toMatchObject({
      capture: {
        settlement: { cleanup_outcome: "failed" },
        residual_unknowns: expect.arrayContaining([intervention]),
      },
    });
  } finally {
    rendererFails = false;
    await cleanup.cleanupLease?.release();
  }
});

it("a historical report neither invents nor erases intervention", async () => {
  const observed = await observedCleanup(true);
  const historical: ProcessCaptureCleanupOutcome = {
    report: observed.report,
    cleanupLease: undefined,
  };
  const untouched = resolveProcessResult(
    emptyProcessCapture(),
    undefined,
    historical,
  );
  expect(untouched.settlement.cleanup_outcome).toBe("not_required");
  expect(untouched.residual_unknowns).not.toContainEqual(intervention);

  const capture = resolveProcessResult(pendingCapture(), undefined, observed);
  const restored = resolveProcessResult(capture, undefined, historical);
  expect(restored.settlement.cleanup_outcome).toBe("cleaned");
  expect(restored.residual_unknowns).toContainEqual(intervention);
  expect(restored.settlement).toEqual(capture.settlement);
  expect(restored.residual_unknowns).toEqual(capture.residual_unknowns);
});

it.each([false, true])(
  "retains intervention before a capture exists, including failed cleanup: %s",
  async (cleanupFails) => {
    let rendererFails = cleanupFails;
    const cleanup = await observedCleanup(true, () => rendererFails);
    const observations = terminalObservations("collected terminal output");
    observations.settlement = {
      state: "available",
      value: { state: "quiesced", elapsed_ms: 12 },
    };
    const failure = new Error("final filesystem snapshot failed");
    try {
      const cause = failedCapture(undefined, failure, cleanup, observations);
      expect(cause.cause).toBe(failure);
      expect(cause.cleanupIncomplete).toBe(cleanupFails);
      expect(cause.partialObservation).toMatchObject({
        observations: {
          frames: observations.frames,
          settlement: observations.settlement,
          filesystem_snapshots: {
            after: { state: "unavailable" },
          },
          residual_unknowns: expect.arrayContaining([intervention]),
        },
      });
      expect(
        analysisErrorProjectionSchema.parse(projectAnalysisError(cause)),
      ).toMatchObject({
        details: {
          partial_observation: {
            execution_failure: failure.message,
            observations: {
              residual_unknowns: expect.arrayContaining([intervention]),
            },
          },
        },
      });
    } finally {
      rendererFails = false;
      await cleanup.cleanupLease?.release();
    }
  },
);

it.each([false, undefined])(
  "does not infer intervention for incomplete observations from %s",
  async (signaled) => {
    const observed = await observedCleanup(false);
    const cleanup: ProcessCaptureCleanupOutcome = {
      report: observed.report,
      cleanupLease: observed.cleanupLease,
      ...(signaled === undefined ? {} : { ownedProcessesSignaled: signaled }),
    };
    const observations = terminalObservations();
    const cause = failedCapture(
      undefined,
      new Error("terminal read failed"),
      cleanup,
      observations,
    );
    const partial = cause.partialObservation;
    if (partial === undefined || !("observations" in partial))
      throw new Error("Expected incomplete observations");
    expect(partial.observations).not.toHaveProperty("residual_unknowns");
    expect(partial.observations.settlement.state).toBe("unavailable");
  },
);
