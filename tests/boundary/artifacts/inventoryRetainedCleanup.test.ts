import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, onTestFinished } from "vitest";

import { inventoryArtifact } from "../../../src/artifacts/inventory/ArtifactInventory.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../../src/resources/ArtifactResourceScope.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

it("cancels an artifact inventory waiting for retained cleanup", async () => {
  const root = await createTestTempDirectory("rea-inventory-cleanup-");
  const path = join(root, "fixture.bin");
  await writeFile(path, "not an artifact");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const gate = phaseGate();
  let releases = 0;
  const owner: ArtifactResourceOwner = {
    kind: "lease",
    resource: path,
    lease: {
      release: async () => {
        releases += 1;
        if (releases === 1) throw new Error("injected inventory close failure");
        if (releases === 2) await gate.hold();
      },
    },
  };
  resources.retain(owner);
  const failed = await resources.release(owner);
  expect(failed.kind).toBe("failed");

  const waiting = new AbortController();
  const reason = new Error("Cancelled during cleanup retry");
  const inspection = inventoryArtifact(path, {
    resourceScope: resources,
    signal: waiting.signal,
  }).then(
    (value) => ({ ok: true as const, value }),
    (cause: unknown) => cause,
  );
  try {
    await gate.reached(inspection, "retained cleanup retry");
    waiting.abort(reason);
    const outcome = await Promise.race([
      inspection,
      nextTurn("waiting for retained cleanup" as const),
    ]);
    expect(outcome).not.toBe("waiting for retained cleanup");
    expect(outcome).toMatchObject({
      reason: "cancelled",
      cancellation: { reason },
    });
    expect(resources.hasPending).toBe(true);
    expect(releases).toBe(2);
  } finally {
    gate.release();
    await inspection;
    await resources.retryCleanup();
  }
  expect(resources.hasPending).toBe(false);
});
