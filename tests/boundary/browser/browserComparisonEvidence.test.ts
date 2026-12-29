import { expect, it } from "vitest";
import {
  compareWebCaptureEvidence,
  compareWebScreenshotEvidence,
} from "../../../src/application/BrowserObservationService.js";
import { compareWebCapturesInputSchema } from "../../../src/domain/webCaptureDiffSchemas.js";
import { EvidenceLedger } from "../../../src/application/investigation/EvidenceLedger.js";
import { scenarioCaptureFixture } from "../../fixtures/browserScenarioCapture.js";
import { passiveNetworkCapture } from "../../fixtures/passiveNetworkCapture.js";
import { browserCaptureComparisonInputSchema } from "../../../src/domain/browserCaptureComparison.js";
import {
  compareWebScreenshotsInputSchema,
  createWebScreenshotArtifact,
} from "../../../src/domain/webScreenshot.js";
import { animatedPngFixture } from "../../fixtures/pngChunk.js";
import { BROWSER_TOOL_CONTRACTS } from "../../../src/contracts/browserToolContracts.js";
import { digestCanonicalValue } from "../../../src/domain/canonicalDigest.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { ok } from "../../../src/domain/result.js";

it("retains distinct offline comparison inputs even when their diff reports match", async () => {
  const compare = async (path: string) => {
    const inspection = passiveNetworkCapture([path]);
    const result = await compareWebCaptureEvidence(
      compareWebCapturesInputSchema.parse({
        before: { inspection },
        after: { inspection },
      }),
    );
    if (!result.ok) throw result.error;
    return parseEvidence(result.value);
  };
  const first = await compare("/customer-a");
  const second = await compare("/customer-b");
  expect(first.normalized_result).toEqual(second.normalized_result);
  expect(first.evidence_id).not.toBe(second.evidence_id);
  expect(first.parameters.comparison_input_sha256).not.toBe(
    second.parameters.comparison_input_sha256,
  );
  expect(first).toMatchObject({
    confidence: "derived",
    authority: "analyst-inference",
    parameters: { before_target_id: "page", after_target_id: "page" },
  });
  expect((await compare("/customer-a")).evidence_id).toBe(first.evidence_id);
  const ledger = new EvidenceLedger();
  expect(ledger.record(first)).toEqual(ok("added"));
  expect(ledger.record(second)).toEqual(ok("added"));
});

it("commits complete scenario inputs and withholds equality across different contexts", async () => {
  const capture = scenarioCaptureFixture();
  const compare = async (after: typeof capture) => {
    const input = browserCaptureComparisonInputSchema.parse({
      before_scenario: capture,
      after_scenario: after,
    });
    const result = await compareWebCaptureEvidence(input);
    if (!result.ok) throw result.error;
    return result.value;
  };
  const first = await compare(capture);
  const second = await compare({
    ...capture,
    duration_ms: capture.duration_ms + 1,
  });
  expect(first.normalized_result).toEqual(second.normalized_result);
  expect(first.evidence_id).not.toBe(second.evidence_id);
  expect(first).toMatchObject({
    confidence: "derived",
    authority: "analyst-inference",
    parameters: { comparison_kind: "browser_scenario" },
    normalized_result: { overall_status: "unchanged" },
  });

  for (const after of [
    { ...capture, browser: { ...capture.browser, product: "Other browser" } },
    {
      ...capture,
      browser: { ...capture.browser, version: "different-version" },
    },
    {
      ...capture,
      scenario: {
        ...capture.scenario,
        start_origin: "https://different.example.test",
      },
    },
  ]) {
    expect((await compare(after)).normalized_result).toMatchObject({
      overall_status: "unknown",
      alignment: {
        status: "partial",
        failures: [{ code: "capture_context_mismatch", step_id: null }],
      },
      artifact_diffs: { total: 0 },
    });
  }
});

it("commits complete screenshot comparison inputs and reports derived provenance", async () => {
  const contract = BROWSER_TOOL_CONTRACTS.find(
    ({ name }) => name === "compare_web_screenshots",
  );
  const input = compareWebScreenshotsInputSchema.parse(
    contract?.examples[0]?.input,
  );
  const result = await compareWebScreenshotEvidence(input);
  if (!result.ok) throw result.error;
  expect(parseEvidence(result.value)).toMatchObject({
    confidence: "derived",
    authority: "analyst-inference",
    parameters: {
      comparison_input_sha256: digestCanonicalValue(input),
      before_artifact_sha256: input.before.sha256,
      after_artifact_sha256: input.after.sha256,
      channel_threshold: input.channel_threshold,
    },
    normalized_result: { status: "identical", compared_pixels: 1 },
  });
});

it.each([
  ["before", true],
  ["after", false],
] as const)(
  "withholds screenshot evidence for an animated PNG in %s despite matching default pixels",
  async (path, animateDefaultImage) => {
    const { fallback, animated } = animatedPngFixture(animateDefaultImage);
    const still = createWebScreenshotArtifact(fallback);
    const input = compareWebScreenshotsInputSchema.parse({
      before: still,
      after: still,
      [path]: createWebScreenshotArtifact(animated),
    });
    const result = await compareWebScreenshotEvidence(input);
    expect(result).toMatchObject({
      ok: false,
      error: {
        operation: "compare_web_screenshots",
        path,
        failure: {
          kind: "unsupported",
          format: "png",
          detail: expect.stringContaining("Animated PNG"),
        },
      },
    });
  },
);
