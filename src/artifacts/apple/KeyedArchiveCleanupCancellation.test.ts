import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it } from "vitest";

import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import {
  inspectBundleKeyedArchive,
  inspectStandaloneKeyedArchive,
} from "./KeyedArchiveReader.js";
import {
  createKeyedArchiveLeafBundle,
  keyedArchiveLeafPath,
} from "./KeyedArchiveReader.fixture.js";

const expectRetainedCleanupCancellation = async (
  inspect: (
    resources: ArtifactResourceScope,
    signal: AbortSignal,
  ) => Promise<unknown>,
) => {
  const resources = new ArtifactResourceScope();
  const gate = phaseGate();
  resources.retain({
    kind: "lease",
    resource: "retained-keyed-archive-neighbour",
    lease: { release: () => gate.hold() },
  });
  const controller = new AbortController();
  const reason = new Error("cancelled while retained cleanup is pending");
  const inspection = inspect(resources, controller.signal);
  try {
    await gate.reached(inspection, "pending keyed archive cleanup");
    controller.abort(reason);
    const outcome = await Promise.race([
      inspection.then(
        () => undefined,
        (cause: unknown) => cause,
      ),
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    expect(outcome).toBeInstanceOf(ArtifactReaderFailure);
    expect(outcome).toMatchObject({ reason: "cancelled", cause: reason });
  } finally {
    controller.abort();
    gate.release();
    await inspection.catch(() => undefined);
    await resources.close();
  }
};

it("cancels bundle keyed archive inspection while an earlier retained cleanup is pending", async () => {
  const { root } = await createKeyedArchiveLeafBundle(
    "rea-keyed-archive-retained-cleanup-",
  );
  await expectRetainedCleanupCancellation((resources, signal) =>
    inspectBundleKeyedArchive({
      bundlePath: root,
      targetSha256: "a".repeat(64),
      parameters: { path: keyedArchiveLeafPath },
      platform: "darwin",
      resources,
      signal,
    }),
  );
});

it("cancels standalone keyed archive inspection while an earlier retained cleanup is pending", async () => {
  const { path } = await createKeyedArchiveLeafBundle(
    "rea-keyed-archive-standalone-retained-cleanup-",
  );
  const targetSha256 = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  await expectRetainedCleanupCancellation((resources, signal) =>
    inspectStandaloneKeyedArchive({
      path,
      selectedPath: path,
      targetSha256,
      parameters: {},
      platform: "darwin",
      resources,
      signal,
    }),
  );
});
