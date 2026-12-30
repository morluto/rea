import { assert, expect, it } from "vitest";
import { failedInspectionDescriptor } from "../../../tests/fixtures/processInspectionCleanup.js";
import { processScenarioSchema } from "../../domain/process/processScenario.js";
import { emptyProcessCapture } from "../../domain/process/processCapture.fixture.js";
import { primaryAnalysisError } from "../../domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  ProcessOwnershipInspectionCancelled,
  ProcessOwnershipIdentityBatchFailure,
} from "../ProcessInspectionCancellation.js";
import { ProcessCaptureError } from "./ProcessCaptureError.js";
import {
  prepareProcessCapture,
  ProcessCaptureResourceScope,
} from "./ProcessCaptureLifecycle.js";

const before = {
  files: [],
  truncated: false,
  completeRoots: [],
  coverage: emptyProcessCapture().truncation_details.filesystem_before,
};
const scenario = processScenarioSchema.parse({
  executable: "/inert/selected-executable",
});
const cases = (["inspector", "baseline"] as const).flatMap((stage) =>
  [false, true].map((batch) => ({ stage, batch })),
);
const prepareFailure = async (
  failure: unknown,
  stage: "inspector" | "baseline",
  cancelAtBaseline?: AbortController,
) => {
  const resources = new ProcessCaptureResourceScope();
  const root = "/fixture/allocated-root";
  const events: string[] = [];
  const observed: unknown = await prepareProcessCapture(
    scenario,
    cancelAtBaseline?.signal,
    async () => {
      events.push("snapshot");
      return before;
    },
    {
      prepareOwnershipInspector: async () => {
        if (stage === "inspector") throw failure;
      },
      createTemporaryRoot: async () => {
        events.push("allocate");
        return root;
      },
      captureOwnershipBaseline: async () => {
        cancelAtBaseline?.abort("later cancellation");
        throw failure;
      },
      cleanup: async (path) => {
        events.push(`remove ${path}`);
      },
    },
    resources,
  ).catch((cause: unknown) => cause);
  assert.instanceOf(observed, ProcessCaptureError);
  const checkRoot = () =>
    expect(events).toEqual(
      stage === "inspector" ? [] : ["allocate", "snapshot", `remove ${root}`],
    );
  checkRoot();
  return { observed, resources, checkRoot };
};

it.each(cases)(
  "projects producer-owned cancellation at $stage (batch: $batch)",
  async ({ stage, batch }) => {
    const reason = { caller: "exact cancellation value" };
    const cancellation = new ProcessOwnershipInspectionCancelled(reason);
    const failure = batch
      ? new ProcessOwnershipIdentityBatchFailure(
          [42, 43].map((pid, requestIndex) => ({
            pid,
            requestIndex,
            cause: cancellation,
          })),
          new Map([
            [
              41,
              { state: "absent" as const, reason: "not-in-snapshot" as const },
            ],
          ]),
        )
      : cancellation;
    const { observed, resources } = await prepareFailure(failure, stage);
    expect(observed.reason).toBe("cancelled");
    expect(observed.cause).toBe(reason);
    expect(projectAnalysisError(observed)).toMatchObject({ code: "cancelled" });
    const primary = primaryAnalysisError(observed);
    expect("inspectionFailure" in primary && primary.inspectionFailure).toBe(
      failure,
    );
    if (batch)
      expect(primary.diagnostics).toMatchObject({
        retained_observation_count: 1,
        rejected_request_count: 2,
      });
    if (stage === "baseline")
      expect(observed.partialObservation).toMatchObject({
        observations: {
          filesystem_snapshots: {
            before: { state: "available", value: before },
          },
        },
      });
    await resources.close();
  },
);

it.each(cases)(
  "retains physical inspection descriptor failure at $stage (batch: $batch)",
  async ({ stage, batch }) => {
    const file = await failedInspectionDescriptor();
    const reason = new Error("recorded cancellation after physical failure");
    const failure = batch
      ? new ProcessOwnershipIdentityBatchFailure(
          [
            { pid: 41, requestIndex: 0, cause: file.failure },
            {
              pid: 42,
              requestIndex: 1,
              cause: new ProcessOwnershipInspectionCancelled(reason),
            },
          ],
          new Map([
            [
              43,
              { state: "absent" as const, reason: "not-in-snapshot" as const },
            ],
          ]),
        )
      : file.failure;
    const { observed, resources, checkRoot } = await prepareFailure(
      failure,
      stage,
    );
    const primary = primaryAnalysisError(observed);
    expect(primary.cause).toBe(failure);
    expect(observed.reason).toBe("capture_failed");
    expect(observed.cleanupResources).toContain(file.path);
    expect(primary.secondaryFailures.map((failure) => failure.cause)).toEqual(
      batch ? [reason] : [],
    );
    expect(projectAnalysisError(observed)).toMatchObject({
      code: "cleanup_incomplete",
    });
    await expect(resources.close()).rejects.toMatchObject({
      cleanupIncomplete: true,
    });
    expect(file.handle.fd).not.toBe(-1);
    file.allow();
    await resources.close();
    checkRoot();
    expect(file.handle.fd).toBe(-1);
    expect(observed.cleanupIncomplete).toBe(false);
    expect(projectAnalysisError(observed)).toMatchObject({
      code: "process_capture_failed",
    });
  },
);

it("preserves a physical AbortError while a later caller cancellation is present", async () => {
  const failure = new DOMException("physical inspection failure", "AbortError");
  const { observed, resources } = await prepareFailure(
    failure,
    "baseline",
    new AbortController(),
  );
  expect(observed.reason).toBe("capture_failed");
  expect(observed.cause).toBe(failure);
  await resources.close();
});
