import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";

import { extractArtifact } from "../../../src/artifacts/extraction/ArtifactExtraction.js";
import { ArtifactReaderFailure } from "../../../src/resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

it("cancels artifact extraction while retained cleanup is pending", async () => {
  const scope = new ArtifactResourceScope();
  const gate = phaseGate();
  scope.retain({
    kind: "lease",
    resource: "retained extraction source close",
    lease: { release: () => gate.hold() },
  });
  const controller = new AbortController();
  const reason = new Error("cancelled while retained cleanup is pending");
  const extraction = extractArtifact(
    {
      inputPath: "/nonexistent/extraction-source",
      inputFormat: "zip",
      outputRoot: "/nonexistent/extraction-output",
      environment: {},
      integrityPolicy: "fail",
      resourceScope: scope,
    },
    controller.signal,
  );
  try {
    await gate.reached(extraction, "pending extraction cleanup");
    controller.abort(reason);
    const outcome = await Promise.race([
      extraction.then(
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
    await extraction.catch(() => undefined);
    await scope.close();
  }
});
