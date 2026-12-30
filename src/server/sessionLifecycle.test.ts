import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { expect, it } from "vitest";

import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { EngineCloseReport } from "../domain/engineCloseReport.js";
import { err, ok } from "../domain/result.js";
import { silentLogger } from "../logger.js";
import type { PartialProcessCaptureObservation } from "../domain/process/processCapture.js";
import { ProcessCaptureError } from "../process/capture/ProcessCaptureError.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { closeWithSessionResources } from "./sessionLifecycle.js";

const discarded = {
  checkpoint: {
    status: "discarded",
    reason: "superseded",
    directory: "/checkpoints",
  },
} as const satisfies EngineCloseReport;

const cleanupFailure = (
  partialObservation?: PartialProcessCaptureObservation,
) =>
  new ProcessCaptureError(
    "Process capture cleanup remains incomplete: denied",
    {
      reason: "cleanup_incomplete",
      executionFailure: "denied",
      ...(partialObservation === undefined ? {} : { partialObservation }),
      cleanup: {
        reason: "denied",
        resources: ["process_capture_resources"],
      },
    },
  );

it("reports a discard on the close that released the edits, not on a close sharing its cleanup failure", async () => {
  const cleanup = cleanupFailure();
  const started = phaseGate();
  const close = closeWithSessionResources({
    logger: silentLogger,
    artifactResources: new ArtifactResourceScope(),
    closeProcessResources: () => started.hold().then(() => err(cleanup)),
  });
  const releasing = close(async () => ok(discarded));
  const other = close(async () => ok(null));
  started.release();
  const [released, untouched] = await Promise.all([releasing, other]);
  if (released.ok || untouched.ok)
    throw new Error("shared cleanup failure was not reported");
  const withDiscard = projectAnalysisError(released.error);
  const withoutDiscard = projectAnalysisError(untouched.error);
  for (const projected of [withDiscard, withoutDiscard])
    expect(projected).toMatchObject({
      code: "cleanup_incomplete",
      recovery: { kind: "retry_cleanup", operation: "close_binary" },
      details: {
        execution_failure: "denied",
        resources: ["process_capture_resources"],
      },
    });
  expect(withDiscard.details?.partial_observation).toEqual(discarded);
  expect(withoutDiscard.details?.partial_observation).toBeUndefined();
  expect(cleanup.partialObservation).toBeUndefined();
  expect(released.error).not.toBe(untouched.error);
});

it("keeps a process capture's collected facts on the close that reports them", async () => {
  const captured = {
    scenario_id: "cap-kept",
  } as unknown as PartialProcessCaptureObservation;
  const cleanup = cleanupFailure(captured);
  const close = closeWithSessionResources({
    logger: silentLogger,
    artifactResources: new ArtifactResourceScope(),
    closeProcessResources: async () => err(cleanup),
  });
  const closed = await close(async () => ok(discarded));
  if (closed.ok) throw new Error("shared cleanup failure was not reported");
  expect(projectAnalysisError(closed.error)).toMatchObject({
    code: "cleanup_incomplete",
    details: {
      partial_observation: {
        checkpoint: discarded.checkpoint,
        cleanup_observation: { scenario_id: "cap-kept" },
      },
    },
  });
  expect(cleanup.partialObservation).toEqual({ scenario_id: "cap-kept" });
});
