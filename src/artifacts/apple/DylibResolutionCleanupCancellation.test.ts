import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it } from "vitest";

import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { traceDylibResolution } from "./DylibResolutionReader.js";
import { buildVersionCommand, machoImage } from "./MachoImage.fixture.js";

it("cancels dylib resolution while an earlier retained cleanup is pending", async () => {
  const root = await createTestTempDirectory("rea-dylib-retained-cleanup-");
  const executable = machoImage({ commands: [buildVersionCommand(1)] });
  const targetPath = join(root, "App");
  await writeFile(targetPath, executable);
  const resources = new ArtifactResourceScope();
  const gate = phaseGate();
  resources.retain({
    kind: "lease",
    resource: "retained dylib neighbour",
    lease: { release: () => gate.hold() },
  });
  const controller = new AbortController();
  const reason = new Error("cancelled while retained cleanup is pending");
  const trace = traceDylibResolution({
    rootPath: root,
    targetPath,
    targetSha256: createHash("sha256").update(executable).digest("hex"),
    enumerateRoots: false,
    parameters: { roots: ["App"] },
    resourceScope: resources,
    signal: controller.signal,
  });
  try {
    await gate.reached(trace, "pending dylib retained cleanup");
    controller.abort(reason);
    const outcome = await Promise.race([
      trace.then(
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
    await trace.catch(() => undefined);
    await resources.close();
  }
});
