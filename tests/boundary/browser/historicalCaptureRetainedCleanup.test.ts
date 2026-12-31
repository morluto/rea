import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it } from "vitest";

import { HistoricalCaptureDecoder } from "../../../src/browser/history/HistoricalCaptureDecoder.js";
import { HAR_CAPTURE_PROVIDER_IDENTITY } from "../../../src/browser/history/CaptureProviderIdentities.js";
import { inspectWebNetworkCaptureInputSchema } from "../../../src/domain/webNetworkCapture.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../../src/resources/ArtifactResourceScope.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { historicalHar } from "../../fixtures/historicalHar.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

const adapter = {
  format: "har" as const,
  identity: HAR_CAPTURE_PROVIDER_IDENTITY,
  command: async () => ({
    command: process.execPath,
    arguments: ["-e", "process.exit(0)"],
  }),
};

it("cancels a capture inspection waiting for retained cleanup", async () => {
  const root = await createTestTempDirectory("rea-capture-cleanup-");
  const path = join(root, "capture.har");
  await writeFile(path, JSON.stringify(historicalHar()));
  const resources = new ArtifactResourceScope();
  const gate = phaseGate();
  let releases = 0;
  const owner: ArtifactResourceOwner = {
    kind: "lease",
    resource: path,
    lease: {
      release: async () => {
        releases += 1;
        if (releases === 1) throw new Error("injected capture close failure");
        if (releases === 2) await gate.hold();
      },
    },
  };
  resources.retain(owner);
  expect((await resources.release(owner)).kind).toBe("failed");
  const decoder = new HistoricalCaptureDecoder(
    [adapter],
    {},
    undefined,
    resources,
  );
  const waiting = new AbortController();
  const reason = new Error("Cancelled during cleanup retry");
  const inspection = decoder
    .inspect(
      inspectWebNetworkCaptureInputSchema.parse({
        capture_path: path,
        format: "har",
      }),
      { signal: waiting.signal },
    )
    .then(
      (result) => ({ result }),
      (cause: unknown) => ({ cause }),
    );
  try {
    await gate.reached(inspection, "retained cleanup retry");
    waiting.abort(reason);
    const outcome = await Promise.race([
      inspection,
      nextTurn("waiting for retained cleanup" as const),
    ]);
    expect(typeof outcome).toBe("object");
    if (typeof outcome === "string") throw new Error(outcome);
    if ("cause" in outcome) throw outcome.cause;
    expect(outcome.result.ok).toBe(false);
    if (outcome.result.ok) throw new Error("Expected cancellation");
    expect(outcome.result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
    });
    expect(resources.hasPending).toBe(true);
    expect(releases).toBe(2);
  } finally {
    gate.release();
    await inspection;
    await resources.retryCleanup();
    await decoder.close();
  }
  expect(resources.hasPending).toBe(false);
});
