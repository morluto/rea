import { expect, it } from "vitest";

import {
  AnalysisOutputError,
  AnalysisTimeoutError,
} from "../domain/analysisErrorCore.js";
import { rizinRollbackFailure } from "./RizinRollbackFailure.js";

it("keeps cleanup ownership and partial output when adding rollback details", () => {
  const secondary = new AnalysisOutputError(
    "annotate_native_function",
    "refresh failed",
  );
  const original = new AnalysisTimeoutError("annotate_native_function", 1000, {
    capturedOutput: {
      stdout: "partial output",
      stderr: "boom",
      truncated: false,
    },
    partialObservation: { phase: "before" },
    cleanup: {
      reason: "owned process did not stop",
      resources: ["owned-process-group"],
    },
  }).retainSecondaryFailure(secondary);

  const wrapped = rizinRollbackFailure(
    "annotate_native_function",
    original,
    "edits were rolled back, except one",
  );

  expect(wrapped).toBeInstanceOf(AnalysisOutputError);
  expect(wrapped.cause).toBe(original);
  expect(wrapped.capturedOutput).toEqual({
    stdout: "partial output",
    stderr: "boom",
    truncated: false,
  });
  expect(wrapped.partialObservation).toEqual({ phase: "before" });
  expect(wrapped.cleanupIncomplete).toBe(true);
  expect(wrapped.cleanupResources).toEqual(["owned-process-group"]);
  expect(wrapped.secondaryFailures).toEqual([secondary]);
});

it("does not report cleanup for a failure whose cleanup is complete", () => {
  const original = new AnalysisOutputError(
    "define_native_data_types",
    "failed",
  );

  const wrapped = rizinRollbackFailure(
    "define_native_data_types",
    original,
    "loaded types could not be removed",
  );

  expect(wrapped.cleanupIncomplete).toBe(false);
  expect(wrapped.cleanupResources).toEqual([]);
});
