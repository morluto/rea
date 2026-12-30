import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import { completeJavaScriptAnalysisSteps } from "./JavaScriptAnalysisControl.js";

const expectCancelled = async (
  steps: Generator<void, number>,
  signal: AbortSignal,
) => {
  const failure = await completeJavaScriptAnalysisSteps(steps, signal).catch(
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(ArtifactReaderFailure);
  if (failure instanceof ArtifactReaderFailure) {
    expect(failure.reason).toBe("cancelled");
    expect(failure.cause).toBe(signal.reason);
  }
};

describe("JavaScript cooperative computation lifecycle", () => {
  it("observes scheduler cancellation and closes abandoned work", async () => {
    const controller = new AbortController();
    const reason = { request: "caller cancelled computation" };
    let released = false;
    function* work(): Generator<void, never> {
      try {
        for (let remaining = 2_000_000; remaining > 0; remaining--) yield;
        throw new Error("Analysis never yielded to the pending cancellation");
      } finally {
        released = true;
      }
    }
    const cancellation = setImmediate().then(() => controller.abort(reason));
    await expectCancelled(work(), controller.signal);
    await cancellation;
    expect(released).toBe(true);
  });

  it("does not start pre-cancelled work and preserves completed values", async () => {
    const controller = new AbortController();
    const reason = { request: "caller cancelled computation" };
    controller.abort(reason);
    let started = false;
    function* work(): Generator<void, number> {
      started = true;
      yield;
      return 42;
    }
    await expectCancelled(work(), controller.signal);
    expect(started).toBe(false);
    expect(await completeJavaScriptAnalysisSteps(work())).toBe(42);
  });
});
