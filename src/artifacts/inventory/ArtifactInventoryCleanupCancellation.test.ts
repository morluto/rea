import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { inventoryArtifact } from "./ArtifactInventory.js";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../resources/ArtifactResourceScope.js";

it("cancels an inventory waiting for retained cleanup", async () => {
  const root = await createTestTempDirectory("rea-inventory-cleanup-");
  const path = join(root, "fixture.txt");
  await writeFile(path, "fixture bytes");
  const resources = closedAfterTest(new ArtifactResourceScope());
  const gate = phaseGate();
  let releases = 0;
  const owner: ArtifactResourceOwner = {
    kind: "lease",
    resource: "/tmp/rea-inventory-retained",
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

  const controller = new AbortController();
  const reason = new Error("Cancelled during inventory cleanup retry");
  const pending = inventoryArtifact(path, {
    resourceScope: resources,
    signal: controller.signal,
  }).catch((cause: unknown) => cause);
  try {
    const reached = gate.reached(pending, "retained cleanup retry");
    await reached;
    controller.abort(reason);
    const outcome = await Promise.race([
      pending,
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    if (!(outcome instanceof ArtifactReaderFailure))
      throw new Error("Expected an artifact reader cancellation");
    expect(outcome.reason).toBe("cancelled");
    expect(outcome.cancellation?.reason).toBe(reason);
    expect(releases).toBe(2);
    expect(resources.hasPending).toBe(true);
  } finally {
    gate.release();
    await pending;
  }
  await resources.retryCleanup();
  expect(resources.hasPending).toBe(false);
  expect(releases).toBe(2);
});
