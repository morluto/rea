import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, onTestFinished } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../../src/resources/ArtifactResourceScope.js";
import { readReferenceSource } from "../../../src/reference/ReferenceSourceReader.js";

it("honors cancellation while retrying a retained reference source cleanup", async () => {
  const root = await createTestTempDirectory("rea-reference-retained-");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const gate = phaseGate();
  let releases = 0;
  const owner: ArtifactResourceOwner = {
    kind: "lease",
    resource: root,
    lease: {
      release: async () => {
        releases += 1;
        if (releases === 1) throw new Error("injected directory close failure");
        await gate.hold();
      },
    },
  };
  resources.retain(owner);
  const failed = await resources.release(owner);
  expect(failed.kind).toBe("failed");

  const controller = new AbortController();
  const reason = new Error("Reference read cancelled during cleanup");
  const reading = readReferenceSource(root, resources, {
    signal: controller.signal,
  });
  try {
    await gate.reached(reading, "retained reference cleanup");
    controller.abort(reason);
    const outcome = await Promise.race([
      reading,
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    if (outcome.ok) throw new Error("Expected cancellation during cleanup");
    expect(outcome.error.code).toBe("cancelled");
    expect(outcome.error.cause).toMatchObject({
      reason: "cancelled",
      cancellation: { reason },
    });
    expect(releases).toBe(2);
    expect(resources.hasPending).toBe(true);
  } finally {
    controller.abort();
    gate.release();
    await reading;
  }

  const recovered = await readReferenceSource(root, resources, {
    signal: new AbortController().signal,
  });
  if (!recovered.ok) throw recovered.error;
  expect(resources.hasPending).toBe(false);
  expect(releases).toBe(2);
});
