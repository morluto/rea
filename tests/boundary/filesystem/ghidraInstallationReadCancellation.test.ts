import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, onTestFinished } from "vitest";

import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { readGhidraExecutableHeader } from "../../../src/ghidra/GhidraExecutableHeader.js";
import { verifiedGhidraApplicationProperties } from "../../../src/ghidra/GhidraInstallation.fixture.js";
import { readGhidraInstallationProperties } from "../../../src/ghidra/GhidraInstallationProperties.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../../src/resources/ArtifactResourceScope.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

const retainedCloseOwner = (
  path: string,
  gate: ReturnType<typeof phaseGate>,
) => {
  let releases = 0;
  const owner: ArtifactResourceOwner = {
    kind: "lease",
    resource: path,
    lease: {
      release: async () => {
        releases += 1;
        if (releases === 1)
          throw new Error("injected descriptor close failure");
        await gate.hold(undefined);
      },
    },
  };
  return owner;
};

it("cancels an executable header read while a retained descriptor close is retried", async () => {
  const root = await createTestTempDirectory("rea-ghidra-header-cleanup-");
  const path = join(root, "decompile");
  await writeFile(path, "header fixture");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const gate = phaseGate();
  const owner = retainedCloseOwner(path, gate);
  resources.retain(owner);
  expect((await resources.release(owner)).kind).toBe("failed");
  const cancellation = new AbortController();
  const reason = new Error("Cancelled during retained cleanup retry");
  const reading = readGhidraExecutableHeader(path, {
    resourceOwner: resources.forCloseOwners(),
    signal: cancellation.signal,
  });
  try {
    await gate.reached(reading, "retained cleanup retry");
    cancellation.abort(reason);
    const outcome = await Promise.race([
      reading,
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    if (outcome.ok) throw new Error("Expected cancellation during cleanup");
    expect(projectAnalysisError(outcome.error)).toMatchObject({
      code: "cancelled",
    });
    expect(outcome.error.cause).toBe(reason);
    expect(resources.hasPending).toBe(true);
  } finally {
    gate.release();
    await reading;
  }
  const recovered = await readGhidraExecutableHeader(path, {
    resourceOwner: resources.forCloseOwners(),
  });
  if (!recovered.ok) throw recovered.error;
  expect(recovered.value.bytes.toString()).toBe("header fixture");
  expect(resources.hasPending).toBe(false);
});

it("cancels an installation properties read while a retained descriptor close is retried", async () => {
  const root = await createTestTempDirectory("rea-ghidra-properties-cleanup-");
  const path = join(root, "application.properties");
  await writeFile(path, verifiedGhidraApplicationProperties);
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const gate = phaseGate();
  const owner = retainedCloseOwner(path, gate);
  resources.retain(owner);
  expect((await resources.release(owner)).kind).toBe("failed");
  const cancellation = new AbortController();
  const reason = new Error("Cancelled during retained cleanup retry");
  const reading = readGhidraInstallationProperties(path, {
    resourceOwner: resources.forCloseOwners(),
    signal: cancellation.signal,
  }).catch((cause: unknown) => cause);
  try {
    await gate.reached(reading, "retained cleanup retry");
    cancellation.abort(reason);
    const outcome = await Promise.race([
      reading,
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    if (!(outcome instanceof AnalysisError))
      throw new Error("Expected cancellation during cleanup", {
        cause: outcome,
      });
    expect(projectAnalysisError(outcome)).toMatchObject({ code: "cancelled" });
    expect(outcome.cause).toBe(reason);
    expect(resources.hasPending).toBe(true);
  } finally {
    gate.release();
    await reading;
  }
  expect(
    await readGhidraInstallationProperties(path, {
      resourceOwner: resources.forCloseOwners(),
    }),
  ).toBe(verifiedGhidraApplicationProperties);
  expect(resources.hasPending).toBe(false);
});
