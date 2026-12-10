import assert from "node:assert/strict";
import { completeVerifierRun } from "./verifier-run.mjs";

/** Finish every owned resource and verify lineage before releasing fixture inputs. */
export async function finishScreenshotVerifier(
  run,
  fixture,
  closeTasks,
  failures = [],
) {
  const cleanupFailures = [];
  let completed;
  try {
    await fixture.closeEarly([
      ...closeTasks,
      async () => {
        completed = await completeVerifierRun(run);
        const lineage = completed.process_lineage;
        assert.equal(lineage.status, "verified", JSON.stringify(lineage));
        assert.deepEqual(
          lineage.descendants,
          [],
          "Screenshot verifier left live descendants",
        );
      },
    ]);
    await fixture.release();
  } catch (cause) {
    cleanupFailures.push(
      ...(cause instanceof AggregateError ? cause.errors : [cause]),
    );
  }
  if (failures.length || cleanupFailures.length) {
    const failure = new AggregateError(
      [...failures, ...cleanupFailures],
      cleanupFailures.length
        ? `Screenshot verifier cleanup failed; workspace retained at ${fixture.path}`
        : "Screenshot verification failed",
    );
    throw cleanupFailures.length
      ? Object.assign(failure, { cleanupLeases: [fixture] })
      : failure;
  }
  return completed;
}
