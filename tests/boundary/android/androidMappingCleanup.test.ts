import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { readAndroidMapping } from "../../../src/android/AndroidMappingFile.js";
import { expectCancellationDuringRetry } from "../../fixtures/descriptorCloseFailure.js";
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

  await expectCancellationDuringRetry(
    gate,
    (signal) => readAndroidMapping(path, OPERATION, resources, signal),
    () => {
      expect(releases).toBe(2);
      expect(resources.hasPending).toBe(true);
    },
  );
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
