import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, onTestFinished } from "vitest";

import { readJvmMemberPage } from "../../../src/artifacts/JvmMemberReader.js";
import type { BinaryTarget } from "../../../src/domain/binaryTargetTypes.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../../src/resources/ArtifactResourceScope.js";
import { javaClassFile } from "../../fixtures/javaClassFile.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

it("cancels a JVM member page while a retained cleanup retries", async () => {
  const root = await createTestTempDirectory("rea-jvm-member-");
  const path = join(root, "Fixture.class");
  const bytes = javaClassFile();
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
        await gate.hold();
      },
    },
  };
  resources.retain(owner);
  const failed = await resources.release(owner);
  expect(failed.kind).toBe("failed");

  const target = {
    kind: "artifact",
    format: "jvm-class",
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    jvmClass: {
      kind: "jvm-class",
      internal_name: "Fixture",
      major_version: 52,
      minor_version: 0,
      access_flags: 0x21,
      constant_pool_slots: 4,
      interface_count: 0,
      field_count: 0,
      method_count: 0,
      attribute_count: 0,
    },
  } satisfies Extract<BinaryTarget, { format: "jvm-class" }>;

  const waiting = new AbortController();
  const reason = new Error("Cancelled during cleanup retry");
  const inspection = readJvmMemberPage(
    target,
    { table: "fields", offset: 0, limit: 1 },
    resources,
    waiting.signal,
  );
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
  } finally {
    gate.release();
    await inspection.catch(() => {});
  }
  await resources.run(async () => undefined);
  expect(resources.hasPending).toBe(false);
});
