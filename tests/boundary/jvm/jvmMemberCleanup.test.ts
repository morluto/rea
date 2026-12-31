import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, onTestFinished } from "vitest";

import { readJvmMemberPage } from "../../../src/artifacts/JvmMemberReader.js";
import { parseJvmClassMetadata } from "../../../src/domain/java/jvmClassFile.js";
import type { BinaryTarget } from "../../../src/domain/binaryTargetTypes.js";
import {
  ArtifactResourceRetryFailure,
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../../src/resources/ArtifactResourceScope.js";
import { javaClassFileWithDeclarations } from "../../fixtures/javaClassFile.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

it.each([false, true])(
  "cancels a JVM member page during cleanup retry (fails again: %s)",
  async (failsAgain) => {
    const root = await createTestTempDirectory("rea-jvm-member-");
    const path = join(root, "Fixture.class");
    const bytes = javaClassFileWithDeclarations();
    await writeFile(path, bytes);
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
          if (releases === 1)
            throw new Error("injected descriptor close failure");
          if (releases === 2) {
            await gate.hold();
            if (failsAgain) throw new Error("injected retry failure");
          }
        },
      },
    };
    resources.retain(owner);
    const failed = await resources.release(owner);
    expect(failed.kind).toBe("failed");

    const jvmClass = parseJvmClassMetadata(bytes);
    if (jvmClass === null) throw new Error("Expected a valid Java class");
    const target = {
      kind: "artifact",
      format: "jvm-class",
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      jvmClass,
    } satisfies Extract<BinaryTarget, { format: "jvm-class" }>;

    const waiting = new AbortController();
    const reason = new Error("Cancelled during cleanup retry");
    const read = (signal?: AbortSignal) =>
      readJvmMemberPage(
        target,
        { table: "fields", offset: 0, limit: 1 },
        resources,
        signal,
      );
    const inspection = read(waiting.signal);
    try {
      await gate.reached(inspection, "retained cleanup retry");
      waiting.abort(reason);
      const outcome = await Promise.race([
        inspection.then(
          () => "resolved" as const,
          (cause: unknown) => cause,
        ),
        nextTurn("waiting for retained cleanup" as const),
      ]);
      expect(outcome).not.toBe("waiting for retained cleanup");
      expect(outcome).toMatchObject({
        reason: "cancelled",
        cancellation: { reason },
      });
      expect(resources.hasPending).toBe(true);
      expect(releases).toBe(2);
      const retry = resources.retryCleanup();
      gate.release();
      if (failsAgain)
        await expect(retry).rejects.toBeInstanceOf(
          ArtifactResourceRetryFailure,
        );
      else await retry;
      expect(resources.hasPending).toBe(failsAgain);
    } finally {
      gate.release();
      await inspection.catch(() => {});
    }
    expect(await read()).toMatchObject({
      internal_name: "Hello",
      table: "fields",
      items: [{ index: 0, name: "field" }],
      coverage: { examined: 1, total: 2, next_offset: 1 },
    });
    expect(releases).toBe(failsAgain ? 3 : 2);
    expect(resources.hasPending).toBe(false);
  },
);
