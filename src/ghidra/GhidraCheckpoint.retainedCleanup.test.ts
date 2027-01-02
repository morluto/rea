import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { createAnalysisProfile } from "../domain/analysisProfile.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { acquireOwnedLease } from "../process/OwnedLease.js";

vi.mock("../process/OwnedLease.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../process/OwnedLease.js")>();
  return { ...actual, acquireOwnedLease: vi.fn(actual.acquireOwnedLease) };
});

const leases = await vi.importActual<typeof import("../process/OwnedLease.js")>(
  "../process/OwnedLease.js",
);
import {
  GhidraCheckpoint,
  resolveGhidraCheckpoint,
} from "./GhidraCheckpoint.js";

const owners: GhidraCheckpoint[] = [];
afterEach(async () => {
  vi.mocked(acquireOwnedLease)
    .mockReset()
    .mockImplementation(leases.acquireOwnedLease);
  for (const owner of owners.splice(0))
    await owner.retryCleanup().catch(() => undefined);
});

it.skipIf(process.platform === "win32")(
  "cancels a checkpoint save waiting for retained lease cleanup",
  async () => {
    const root = await createTestTempDirectory(
      "rea-checkpoint-retained-cleanup-",
    );
    const resources = new ArtifactResourceScope();
    const profile = createAnalysisProfile(
      { id: "ghidra", name: "Ghidra", version: "12.1.4" },
      { import_mode: "test" },
    );
    const selection = await resolveGhidraCheckpoint(
      root,
      "1".repeat(64),
      profile,
      resources,
    );
    const owner = new GhidraCheckpoint(selection, resources);
    owners.push(owner);
    const packed = join(root, "fixture.gzf");
    await writeFile(packed, "controlled packed bytes");
    const gate = phaseGate();
    vi.mocked(acquireOwnedLease).mockImplementationOnce(async (input) => {
      const result = await leases.acquireOwnedLease(input);
      if (!result.acquired) return result;
      let failed = false;
      return {
        acquired: true,
        lease: {
          ...result.lease,
          release: async () => {
            if (!failed) {
              failed = true;
              throw new Error("controlled lease release failure");
            }
            await gate.hold();
            await result.lease.release();
          },
        },
      };
    });
    await owner.admit("writer");
    const retained = await owner.publish(packed).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(retained).toBeInstanceOf(Error);
    expect(owner.hasResources).toBe(true);
    const edited = join(root, "edited.gzf");
    await writeFile(edited, "edited packed bytes");
    const controller = new AbortController();
    const reason = {
      caller: "cancel during retained checkpoint lease cleanup",
    };
    const saving = owner.publish(edited, controller.signal);
    try {
      await gate.reached(saving, "retained checkpoint lease cleanup");
      controller.abort(reason);
      const outcome = await Promise.race([
        saving.then(
          () => "saved" as const,
          (cause: unknown) => ({ cause }),
        ),
        nextTurn("waiting for retained checkpoint lease cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      expect(outcome.cause).toBeInstanceOf(AnalysisCancelledError);
      expect((outcome.cause as AnalysisCancelledError).cause).toBe(reason);
      expect(owner.hasResources).toBe(true);
    } finally {
      gate.release();
      await saving.catch(() => undefined);
    }
    await nextTurn();
    await owner.retryCleanup();
    expect(owner.hasResources).toBe(false);
    await resources.close();
  },
);
