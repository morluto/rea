import { setImmediate as nextTurn } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { readAndroidMapping } from "../../../src/android/AndroidMappingFile.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../../src/resources/ArtifactResourceScope.js";

const OPERATION = "inspect_android_class";

it("honors cancellation while retrying a retained mapping close", async () => {
  const root = await createTestTempDirectory("rea-android-mapping-");
  const path = join(root, "mapping.txt");
  await writeFile(path, "example.Old -> a:\n");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close().catch(() => undefined));
  const gate = phaseGate();
  let releases = 0;
  const owner: ArtifactResourceOwner = {
    kind: "lease",
    resource: path,
    lease: {
      release: async () => {
        releases += 1;
        if (releases === 1)
          throw new Error("injected descriptor close failure");
        await gate.hold();
      },
    },
  };
  resources.retain(owner);
  const failed = await resources.release(owner);
  expect(failed.kind).toBe("failed");

  const waiting = new AbortController();
  const reading = readAndroidMapping(
    path,
    OPERATION,
    resources,
    waiting.signal,
  );
  try {
    await gate.reached(reading, "retained mapping close retry");
    const reason = new Error("cancelled while mapping cleanup retries");
    waiting.abort(reason);
    const outcome = await Promise.race([
      reading,
      nextTurn("waiting for retained mapping cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    if (outcome.ok) throw new Error("Expected cancellation during cleanup");
    expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
    expect(outcome.error.cause).toBe(reason);
    expect(releases).toBe(2);
  } finally {
    waiting.abort();
    gate.release();
  }
  const retried = await readAndroidMapping(
    path,
    OPERATION,
    resources,
    new AbortController().signal,
  );
  if (!retried.ok) throw retried.error;
  expect(resources.hasPending).toBe(false);
  expect(releases).toBe(2);
});
