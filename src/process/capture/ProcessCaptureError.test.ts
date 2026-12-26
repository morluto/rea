import { assert, expect, it } from "vitest";
import { AnalysisCleanupLease } from "../../resources/AnalysisCleanupLease.js";
import { ProcessCaptureReadFailure } from "./ProcessCaptureRead.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { analysisErrorWithCleanupFailure } from "../../domain/analysisErrorCleanup.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { DarwinProcessOwnershipInspectionError } from "../DarwinProcessRunTokenReader.js";
import {
  normalizeCaptureFailure,
  ProcessCaptureError,
} from "./ProcessCaptureError.js";
import { resolveProcessResult } from "./ProcessCaptureLifecycle.js";
import type { ProcessCaptureCleanupReport } from "../../domain/process/processCapture.js";
import { releaseOwnedCleanup } from "../../../tests/support/cleanupRelease.js";

const cleanupReport = {
  owned_process_group: { state: "not_required" as const, reason: null },
  terminal_renderer: { state: "not_required" as const, reason: null },
  temporary_root: { state: "cleaned" as const, reason: null },
};
const finalize = (
  error: ProcessCaptureError,
  report: ProcessCaptureCleanupReport,
) => {
  try {
    resolveProcessResult(undefined, error, { report, cleanupLease: undefined });
  } catch (cause) {
    assert.instanceOf(cause, ProcessCaptureError);
    return cause;
  }
  throw new Error("Expected capture failure");
};

const fixture = () => {
  const cleanup = new ProviderCleanupError(
    "process-ownership",
    ["/owned/helper-root"],
    { reason: "controlled removal failure" },
  );
  const compiler = new DarwinProcessOwnershipInspectionError(
    "compiler failed",
    {
      cleanupFailure: cleanup,
      capturedOutput: {
        stdout: "observed stdout",
        stderr: "controlled compiler diagnostic",
        truncated: false,
        stdout_bytes: 15,
        stderr_bytes: 30,
        exit_code: 7,
        signal: null,
      },
      compilerOutcome: {
        outcome: "exited",
        code: 7,
        signal: null,
        stderr: "controlled compiler diagnostic",
        stderrBytes: 30,
        stderrTruncated: false,
        outputTruncated: false,
        killed: false,
      },
    },
  );
  const error = normalizeCaptureFailure(compiler);
  assert.instanceOf(error, ProcessCaptureError);
  return { cleanup, compiler, error };
};

it("preserves the compiler output and live cleanup owner through finalization and normalization after retry", () => {
  const { cleanup, compiler, error } = fixture();
  expect(error.cause).toBe(compiler);
  expect(error).toMatchObject({
    cleanupIncomplete: true,
    cleanupResources: ["/owned/helper-root"],
    capturedOutput: { stderr: "controlled compiler diagnostic", exit_code: 7 },
  });
  expect(projectAnalysisError(error)).toMatchObject({
    code: "cleanup_incomplete",
  });
  const finalized = finalize(error, cleanupReport);
  expect(finalized.cleanupIncomplete).toBe(true);
  expect(finalized.cleanupReport).toEqual(cleanupReport);
  expect(finalized.capturedOutput).toMatchObject({
    stdout: "observed stdout",
    stderr: "controlled compiler diagnostic",
    exit_code: 7,
  });
  releaseOwnedCleanup(cleanup);
  expect(error.cleanupIncomplete).toBe(false);
  expect(error.capturedOutput?.exit_code).toBe(7);
  expect(finalized.cleanupIncomplete).toBe(false);
  expect(normalizeCaptureFailure(compiler)).toMatchObject({
    cleanupIncomplete: false,
    capturedOutput: { exit_code: 7 },
  });
});

it("marks a timed-out Darwin compiler inspection as retryable", () => {
  const compiler = new DarwinProcessOwnershipInspectionError(
    "compiler timed out",
    {
      compilerOutcome: {
        outcome: "timed_out",
        code: "ETIMEDOUT",
        signal: null,
        stderr: "compiler deadline exceeded",
        stderrTruncated: false,
        outputTruncated: false,
        killed: true,
        timeoutMs: 5_000,
      },
    },
  );

  const normalized = normalizeCaptureFailure(compiler);
  expect(normalized).toMatchObject({
    retryable: true,
    capturedOutput: undefined,
  });
  assert.instanceOf(normalized, ProcessCaptureError);
  expect(projectAnalysisError(normalized)).toMatchObject({
    retryable: true,
    retry_class: "same_call",
  });
});

it("keeps a retryable capture's choice while its cleanup is pending", () => {
  const error = new ProcessCaptureError("compiler timed out", {
    reason: "cleanup_incomplete",
    retryable: true,
  });
  expect(error.retryable).toBe(true);
  expect(projectAnalysisError(error)).toMatchObject({
    code: "cleanup_incomplete",
    retryable: false,
    retry_class: "change_first",
  });
});

it("keeps later capture cleanup unresolved after compiler cleanup succeeds", () => {
  const { cleanup, error } = fixture();
  const finalized = finalize(error, {
    ...cleanupReport,
    temporary_root: { state: "failed", reason: "capture root removal denied" },
  });
  expect(finalized).toMatchObject({
    cleanupIncomplete: true,
    capturedOutput: { exit_code: 7 },
    cleanupResources: expect.arrayContaining([
      "/owned/helper-root",
      "temporary_root",
    ]),
  });
  releaseOwnedCleanup(cleanup);
  expect(finalized).toMatchObject({ cleanupIncomplete: true });
});

it.each(["compiler first", "capture first"] as const)(
  "keeps both cleanup owners through %s retry",
  (order) => {
    const { cleanup, error } = fixture();
    const captureCleanup = new ProviderCleanupError(
      "process-capture",
      ["/owned/capture-root"],
      { reason: "controlled capture root failure" },
    );
    const finalized = error.withFinalization({
      cleanupFailure: captureCleanup,
      cleanupReport,
    });
    const first = order === "compiler first" ? cleanup : captureCleanup;
    const second = order === "compiler first" ? captureCleanup : cleanup;
    releaseOwnedCleanup(first);
    expect(finalized.cleanupIncomplete).toBe(true);
    releaseOwnedCleanup(second);
    expect(finalized.cleanupIncomplete).toBe(false);
    expect(finalized.capturedOutput?.exit_code).toBe(7);
  },
);

it("does not infer captured stdout from partial compiler diagnostics", () => {
  const { compiler } = fixture();
  const partial = new DarwinProcessOwnershipInspectionError(
    "partial diagnostics",
    {
      compilerOutcome: compiler.compilerOutcome!,
    },
  );
  expect(normalizeCaptureFailure(partial)).toMatchObject({
    capturedOutput: undefined,
  });
});

it.each([
  {
    kind: "completed",
    value: { sha256: "completed digest", identity: { dev: 1n, ino: 2n } },
  },
  { kind: "failed", cause: undefined },
] as const)(
  "retains the $kind read through finalization and cleanup",
  async (outcome) => {
    const lease = new AnalysisCleanupLease(
      async () => undefined,
      ["selected-file"],
    );
    const original = new ProcessCaptureReadFailure({
      path: "selected-file",
      outcome: structuredClone(outcome),
      cleanupCause: new Error("close denied after read"),
      cleanupLease: lease,
      signal: undefined,
    });
    const finalized = original.withFinalization({ cleanupReport });
    expect(finalized.cleanupPrimary).toBe(original);
    expect(original.outcome).toStrictEqual(outcome);
    expect(finalized.cleanupIncomplete).toBe(true);
    expect(projectAnalysisError(finalized)).toMatchObject({
      code: "cleanup_incomplete",
      details: { cleanup_report: cleanupReport },
    });
    await lease.release();
    expect(finalized.cleanupIncomplete).toBe(false);
    expect(finalized.cleanupPrimary).toBe(original);
    expect(original.outcome).toStrictEqual(outcome);
    expect(projectAnalysisError(finalized)).toMatchObject({
      code: "process_capture_failed",
      details: { cleanup_report: cleanupReport },
    });
  },
);

it("inherits primary diagnostics without duplicating finalization history", () => {
  const primary = new ProcessCaptureError("read failed", {
    diagnostics: { read_stage: "metadata" },
  });
  const finalized = primary.withFinalization({ cleanupReport });
  const projected = projectAnalysisError(finalized);
  expect(projected.details).toMatchObject({
    diagnostics: { read_stage: "metadata" },
    cleanup_report: cleanupReport,
  });
  expect(projected.details).not.toHaveProperty("cleanup_history");
});

it("keeps the primary's own execution failure when cleanup stays incomplete", () => {
  const composed = analysisErrorWithCleanupFailure(
    new ProcessCaptureError("read failed", {
      executionFailure: "metadata read failed",
    }),
    new ProviderCleanupError(
      "process",
      ["/tmp/capture-root"],
      { reason: "remove failed" },
      { operation: "capture_process" },
    ),
    "capture_process",
  );
  const projected = projectAnalysisError(composed);
  expect(projected.code).toBe("cleanup_incomplete");
  expect(projected.details).toMatchObject({
    cleanup: "incomplete",
    execution_failure: "metadata read failed",
  });
  releaseOwnedCleanup(composed);
});
