import { expect, it } from "vitest";

import { analysisErrorWithCancellation } from "./analysisErrorCancellation.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
} from "./analysisErrorCore.js";

it("returns the cancellation itself when nothing failed first", () => {
  const cancellation = new AnalysisCancelledError("inspect_thing");
  expect(analysisErrorWithCancellation(undefined, cancellation)).toBe(
    cancellation,
  );
});

it("retains the first cancellation for each cause beside an established failure", () => {
  const operation = "inspect_thing";
  const failure = new AnalysisInputError(operation);
  const cause = new Error("caller cancelled");
  const first = new AnalysisCancelledError(operation, { cause });
  const duplicate = new AnalysisCancelledError(operation, { cause });
  const another = new AnalysisCancelledError(operation, {
    cause: new Error("another caller cancelled"),
  });

  expect(analysisErrorWithCancellation(failure, first)).toBe(failure);
  analysisErrorWithCancellation(failure, duplicate);
  analysisErrorWithCancellation(failure, another);

  expect(failure.secondaryFailures).toHaveLength(2);
  expect(failure.secondaryFailures[0]).toBe(first);
  expect(failure.secondaryFailures[1]).toBe(another);
});
