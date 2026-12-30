import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import { reconstructJavaScriptArtifact } from "../../../../src/application/javascript/JavaScriptArtifactReconstruction.js";
import { javascriptSourceAnalysis } from "../../../../src/composition/javascriptSourceAnalysis.js";
import { analyzeJavaScriptApplicationInputSchema } from "../../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { ArtifactReaderFailure } from "../../../../src/resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../../../src/resources/ArtifactResourceScope.js";
import { phaseGate } from "../../../support/lifecycleHarness.js";

it("cancels JavaScript artifact reconstruction while retained cleanup retries", async () => {
  const scope = new ArtifactResourceScope();
  const gate = phaseGate();
  scope.retain({
    kind: "lease",
    resource: "retained-javascript-reader",
    lease: { release: () => gate.hold() },
  });
  const input = analyzeJavaScriptApplicationInputSchema.parse({
    input_path: "/nonexistent/javascript-application",
  });
  const controller = new AbortController();
  const reconstruction = reconstructJavaScriptArtifact(
    input,
    scope,
    javascriptSourceAnalysis,
    controller.signal,
  );
  try {
    await gate.reached(reconstruction, "retained cleanup retry");
    const reason = new Error("Cancelled during retained cleanup retry");
    controller.abort(reason);
    const outcome = await Promise.race([
      reconstruction.then(
        () => undefined,
        (error: unknown) => error,
      ),
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    expect(outcome).toBeInstanceOf(ArtifactReaderFailure);
    expect(outcome).toMatchObject({ reason: "cancelled", cause: reason });
  } finally {
    controller.abort();
    gate.release();
    await reconstruction.catch(() => undefined);
    await scope.close();
  }
});
