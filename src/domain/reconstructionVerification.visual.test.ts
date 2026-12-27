import { deflateSync } from "node:zlib";
import { pngFromIdat } from "../../tests/fixtures/pngChunk.js";
import type { WebScreenshotRegion } from "./screenshotRegion.js";
import { completeCapture } from "./browserCompleteness.fixture.js";
import { describe, expect, it } from "vitest";

import { createEvidence, type Evidence } from "./evidence.js";
import { createEvidenceBundle } from "./evidenceBundle.js";
import {
  compareWebScreenshotsInputSchema,
  createWebScreenshotArtifact,
  webScreenshotSchema,
  type WebScreenshotDiff,
} from "./webScreenshot.js";
import { unknownTarget } from "./targetIdentity.js";
import { verifyReconstruction } from "../../tests/support/verifyReconstruction.js";
import { comparePngScreenshots } from "./pngVisualDiff.js";
import { reconstructionVerificationResultSchema } from "./reconstructionVerificationSchemas.js";

const browserProvider = {
  id: "rea-cdp-browser",
  name: "REA Chrome DevTools Protocol observation provider",
  version: "2",
} as const;

const beforePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEElEQVR4AQEFAPr/AAAAAP4BAwD/dUi/yAAAAABJRU5ErkJggg==";
const samePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYGD4BwABAwD/Xb6bfwAAAABJRU5ErkJggg==";
const differentPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgZGT8DwABDQEDO4rAiwAAAABJRU5ErkJggg==";
const widerPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR42mNgYGD4B8IABf0B/aLhVnkAAAAASUVORK5CYII=";

const dictionaryPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEUlEQVR4uwwXAwhjYGBg+AcAAQMA/7BXXg0AAAAASUVORK5CYII=";
const unverifiedDocument = "The captured document could not be verified.";

const screenshot = (
  bytes: string,
  capturedAt: string,
  { limited = false, width = 1, height = 1 } = {},
): Evidence =>
  createEvidence(unknownTarget("not-observed"), browserProvider, {
    predicateType: "rea.web-screenshot",
    operation: "capture_web_screenshot",
    parameters: {},
    result: {
      browser: {
        product: "Chrome/130",
        protocol_version: "1.3",
        revision: "fixture",
        user_agent: "fixture",
        js_version: "fixture",
      },
      target: {
        target_id: "fixture-page",
        url: "https://example.test/",
        origin: "https://example.test",
      },
      captured_at: capturedAt,
      viewport: { width, height },
      artifact: createWebScreenshotArtifact(Buffer.from(bytes, "base64")),
      completeness: {
        ...completeCapture(),
        status: limited ? "attach_limited" : "complete_within_window",
        conditions: [limited ? "attach_limited" : "complete_within_window"],
        attach_limited_sections: limited ? ["screenshot"] : [],
      },
      limitations: limited ? [unverifiedDocument] : [],
    },
    confidence: "observed",
    authority: "external-service",
  });

const comparison = (
  before: Evidence,
  after: Evidence,
  status: "identical" | "different" | "dimension_mismatch",
  threshold = 0,
  spatial?: {
    readonly regions?: readonly WebScreenshotRegion[];
    readonly max_region_pixel_visits?: number;
    readonly max_working_memory_bytes?: number;
    readonly result?: Partial<WebScreenshotDiff>;
  },
): Evidence =>
  createEvidence(unknownTarget("not-observed"), browserProvider, {
    predicateType: "rea.web-screenshot-diff",
    operation: "compare_web_screenshots",
    parameters: {
      before_artifact_sha256: webScreenshotSchema.parse(
        before.normalized_result,
      ).artifact.sha256,
      after_artifact_sha256: webScreenshotSchema.parse(after.normalized_result)
        .artifact.sha256,
      channel_threshold: threshold,
      ...(spatial?.regions === undefined ? {} : { regions: spatial.regions }),
      ...(spatial?.max_region_pixel_visits === undefined
        ? {}
        : {
            max_region_pixel_visits: spatial.max_region_pixel_visits,
          }),
      ...(spatial?.max_working_memory_bytes === undefined
        ? {}
        : { max_working_memory_bytes: spatial.max_working_memory_bytes }),
    },
    result: {
      before: { width: 1, height: 1 },
      after: {
        width: status === "dimension_mismatch" ? 2 : 1,
        height: 1,
      },
      channel_threshold: threshold,
      limitations: [],
      status,
      ...(status === "identical"
        ? {
            compared_pixels: 1,
            changed_pixels: 0,
            changed_ratio: 0,
            maximum_channel_delta: threshold,
            mean_absolute_channel_delta: threshold,
          }
        : status === "different"
          ? {
              compared_pixels: 1,
              changed_pixels: 1,
              changed_ratio: 1,
              maximum_channel_delta: 1,
              mean_absolute_channel_delta: 1,
            }
          : {
              compared_pixels: 0,
              changed_pixels: null,
              changed_ratio: null,
              maximum_channel_delta: null,
              mean_absolute_channel_delta: null,
            }),
      ...(spatial?.result ?? {}),
    },
    confidence: "derived",
    authority: "analyst-inference",
  });

const specification = (
  evidence: Evidence,
  sourceEvidence?: { before_evidence_id: string; after_evidence_id: string },
) => ({
  name: "Visual reconstruction",
  claims: [
    {
      kind: "visual" as const,
      claim_id: "viewport",
      title: "Viewport pixels remain equivalent",
      comparison_evidence_id: evidence.evidence_id,
      dimension: "overall" as const,
      ...(sourceEvidence === undefined
        ? {}
        : { source_evidence: sourceEvidence }),
    },
  ],
});

const verify = (comparisonEvidence: Evidence, sources: Evidence[]) =>
  verifyReconstruction(
    specification(comparisonEvidence),
    createEvidenceBundle([...sources, comparisonEvidence]),
  );

describe("visual reconstruction evidence", () => {
  it("accepts a screenshot comparison and matches its source artifacts", () => {
    const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
    const after = screenshot(samePng, "2026-01-01T00:00:01.000Z");
    const historical = comparison(before, after, "identical");
    expect(historical.normalized_result).not.toHaveProperty("changed_bounds");
    expect(historical.normalized_result).not.toHaveProperty("region_diffs");
    const result = verify(historical, [before, after]);

    expect(result.claims.items).toMatchObject([
      { kind: "visual", status: "pass", observed_status: "unchanged" },
    ]);
    expect(result.summary).toMatchObject({
      total: 1,
      behavioral: 0,
      structural: 0,
      visual: 1,
    });
    expect(
      reconstructionVerificationResultSchema.safeParse({
        ...result,
        summary: { ...result.summary, structural: 1, visual: 0 },
      }).success,
    ).toBe(false);
  });

  it.each([
    ["different", "fail", "changed"],
    ["dimension_mismatch", "unknown", "unknown"],
  ] as const)(
    "projects a %s screenshot diff into reconstruction status",
    (diffStatus, status, observedStatus) => {
      const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
      const mismatch = diffStatus === "dimension_mismatch";
      const after = screenshot(
        mismatch ? widerPng : differentPng,
        "2026-01-01T00:00:01.000Z",
        { width: mismatch ? 2 : 1 },
      );
      const result = verify(comparison(before, after, diffStatus), [
        before,
        after,
      ]);

      expect(result.claims.items).toMatchObject([
        { kind: "visual", status, observed_status: observedStatus },
      ]);
      if (diffStatus === "dimension_mismatch")
        expect(result.recommended_probes).toContainEqual(
          expect.objectContaining({ operation: "capture_web_screenshot" }),
        );
    },
  );
});

describe("spatial reconstruction evidence", () => {
  it("replays ordered regions and rejects changed region parameters or metrics", () => {
    const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
    const after = screenshot(differentPng, "2026-01-01T00:00:01.000Z");
    const region = { x: 0, y: 0, width: 1, height: 1 };
    const row = {
      region,
      status: "identical" as const,
      compared_pixels: 1,
      changed_pixels: 0,
      changed_ratio: 0,
      maximum_channel_delta: 1,
      mean_absolute_channel_delta: 1,
      changed_bounds: null,
    };
    const result = { changed_bounds: null, region_diffs: [row] };
    const current = comparison(before, after, "identical", 1, {
      regions: [region],
      result,
    });
    expect(verify(current, [before, after]).claims.items).toMatchObject([
      { status: "pass" },
    ]);
    for (const changed of [
      { regions: [], result },
      {
        regions: [region],
        result: {
          ...result,
          region_diffs: [{ ...row, mean_absolute_channel_delta: 0.5 }],
        },
      },
    ]) {
      const forged = comparison(before, after, "identical", 1, changed);
      expect(verify(forged, [before, after]).claims.items).toMatchObject([
        {
          status: "unknown",
          observed_status: "unchanged",
          limitations: expect.arrayContaining([
            "Retained screenshot pixels do not corroborate the recorded comparison.",
          ]),
        },
      ]);
    }
  });

  it("enforces the working-memory budget recorded with the comparison", () => {
    const side = 384;
    const viewport = { width: side, height: side };
    const pixels = Buffer.alloc(side * (1 + 4 * side));
    const image = (level: number) =>
      pngFromIdat(side, side, 6, deflateSync(pixels, { level })).toString(
        "base64",
      );
    const before = screenshot(image(1), "2026-01-01T00:00:00.000Z", viewport);
    const after = screenshot(image(9), "2026-01-01T00:00:01.000Z", viewport);
    const verifyWithBudget = (budget: number) =>
      verify(
        comparison(before, after, "identical", 0, {
          max_working_memory_bytes: budget,
          result: {
            before: viewport,
            after: viewport,
            compared_pixels: side ** 2,
          },
        }),
        [before, after],
      ).claims.items;

    expect(verifyWithBudget(1024 * 1024)).toMatchObject([
      {
        status: "unknown",
        limitations: expect.arrayContaining([
          expect.stringContaining("1048576-byte budget"),
        ]),
      },
    ]);
    expect(verifyWithBudget(8 * 1024 * 1024)).toMatchObject([
      { status: "pass" },
    ]);
  });

  it("rejects internally consistent bounds contradicted by retained pixels", () => {
    const image = (red: number) =>
      pngFromIdat(
        2,
        1,
        6,
        deflateSync(Buffer.from([0, red, 0, 0, 255, 0, 0, 0, 255])),
      ).toString("base64");
    const before = screenshot(image(0), "2026-01-01T00:00:00.000Z", {
      width: 2,
    });
    const after = screenshot(image(1), "2026-01-01T00:00:01.000Z", {
      width: 2,
    });
    const region = { x: 0, y: 0, width: 2, height: 1 };
    const bounds = { x: 0, y: 0, width: 1, height: 1 };
    const row = {
      region,
      status: "different" as const,
      compared_pixels: 2,
      changed_pixels: 1,
      changed_ratio: 0.5,
      maximum_channel_delta: 1,
      mean_absolute_channel_delta: 1 / 8,
      changed_bounds: bounds,
    };
    const result = {
      before: { width: 2, height: 1 },
      after: { width: 2, height: 1 },
      compared_pixels: 2,
      changed_pixels: 1,
      changed_ratio: 0.5,
      maximum_channel_delta: 1,
      mean_absolute_channel_delta: 1 / 8,
      changed_bounds: bounds,
      region_diffs: [row],
    };
    expect(
      verify(
        comparison(before, after, "different", 0, {
          regions: [region],
          max_region_pixel_visits: 2,
          result,
        }),
        [before, after],
      ).claims.items,
    ).toMatchObject([{ status: "fail", observed_status: "changed" }]);
    const wrongBounds = { ...bounds, x: 1 };
    const forged = comparison(before, after, "different", 0, {
      regions: [region],
      result: {
        ...result,
        changed_bounds: wrongBounds,
        region_diffs: [{ ...row, changed_bounds: wrongBounds }],
      },
    });
    expect(verify(forged, [before, after]).claims.items).toMatchObject([
      {
        status: "unknown",
        limitations: expect.arrayContaining([
          "Retained screenshot pixels do not corroborate the recorded comparison.",
        ]),
      },
    ]);
  });
});

describe("visual reconstruction capture identity", () => {
  it("rejects an ambiguous artifact-to-capture match", () => {
    const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
    const duplicate = screenshot(beforePng, "2026-01-01T00:00:01.000Z");
    const after = screenshot(samePng, "2026-01-01T00:00:02.000Z");

    expect(() =>
      verify(comparison(before, after, "identical"), [
        before,
        duplicate,
        after,
      ]),
    ).toThrow(/does not identify exactly one captured Evidence record/u);
  });

  it.each([false, true])(
    "checks capture pairs independently when they share one comparison (second pair limited: %s)",
    (limited) => {
      const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
      const after = screenshot(beforePng, "2026-01-01T00:00:01.000Z");
      const repeatedBefore = screenshot(beforePng, "2026-01-01T00:00:02.000Z", {
        limited,
      });
      const repeatedAfter = screenshot(beforePng, "2026-01-01T00:00:03.000Z");
      const saved = comparison(before, after, "identical");
      const spec = specification(saved, {
        before_evidence_id: before.evidence_id,
        after_evidence_id: after.evidence_id,
      });
      const second = specification(saved, {
        before_evidence_id: repeatedBefore.evidence_id,
        after_evidence_id: repeatedAfter.evidence_id,
      }).claims[0]!;
      const bundle = createEvidenceBundle([
        repeatedAfter,
        after,
        saved,
        before,
        repeatedBefore,
      ]);

      const result = verifyReconstruction(
        {
          ...spec,
          claims: [...spec.claims, { ...second, claim_id: "repeated" }],
        },
        bundle,
      );
      expect(result.claims.items).toMatchObject([
        {
          claim_id: "repeated",
          status: limited ? "unknown" : "pass",
          left_evidence_ids: [repeatedBefore.evidence_id],
          right_evidence_ids: [repeatedAfter.evidence_id],
        },
        {
          claim_id: "viewport",
          status: "pass",
          left_evidence_ids: [before.evidence_id],
          right_evidence_ids: [after.evidence_id],
        },
      ]);
    },
  );

  it.each(["explicit", "inferred"] as const)(
    "rejects the same capture pair when the second selector is %s",
    (selection) => {
      const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
      const after = screenshot(samePng, "2026-01-01T00:00:01.000Z");
      const saved = comparison(before, after, "identical");
      const sources = {
        before_evidence_id: before.evidence_id,
        after_evidence_id: after.evidence_id,
      };
      const spec = specification(saved, sources);
      const second = specification(
        saved,
        selection === "explicit" ? sources : undefined,
      ).claims[0]!;

      expect(() =>
        verifyReconstruction(
          {
            ...spec,
            claims: [...spec.claims, { ...second, claim_id: "repeat" }],
          },
          createEvidenceBundle([before, after, saved]),
        ),
      ).toThrow(
        expect.objectContaining({
          issues: expect.arrayContaining([
            expect.objectContaining({
              message: "Claim comparison selectors must be unique",
            }),
          ]),
        }),
      );
    },
  );

  it("rejects an explicit screenshot source whose bytes disagree with that side", () => {
    const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
    const after = screenshot(samePng, "2026-01-01T00:00:01.000Z");
    const saved = comparison(before, after, "identical");
    const spec = specification(saved, {
      before_evidence_id: after.evidence_id,
      after_evidence_id: before.evidence_id,
    });

    expect(() =>
      verifyReconstruction(spec, createEvidenceBundle([before, after, saved])),
    ).toThrow(/before capture Evidence does not match its artifact digest/u);
  });
});

describe("visual reconstruction coverage and corroboration", () => {
  it("withholds a visual verdict when capture attribution is incomplete", () => {
    const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z", {
      limited: true,
    });
    const after = screenshot(samePng, "2026-01-01T00:00:01.000Z");
    const result = verify(comparison(before, after, "identical"), [
      before,
      after,
    ]);

    expect(result.claims.items).toMatchObject([
      {
        status: "unknown",
        observed_status: "unchanged",
        limitations: expect.arrayContaining([
          expect.stringMatching(
            /Screenshot coverage is incomplete.*attach_limited/u,
          ),
          expect.stringContaining(unverifiedDocument),
        ]),
      },
    ]);
    expect(result.recommended_probes).toContainEqual(
      expect.objectContaining({ operation: "capture_web_screenshot" }),
    );
  });

  it("requires the retained pixels to corroborate the reported comparison", () => {
    const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
    const after = screenshot(differentPng, "2026-01-01T00:00:01.000Z");
    const result = verify(comparison(before, after, "identical"), [
      before,
      after,
    ]);

    expect(result.claims.items).toMatchObject([
      {
        status: "unknown",
        observed_status: "unchanged",
        limitations: [
          "Retained screenshot pixels do not corroborate the recorded comparison.",
        ],
      },
    ]);
    expect(
      verify(comparison(before, after, "identical", 1), [before, after]).status,
    ).toBe("pass");
  });
  it("replays recorded changed regions and diff pixels across PNG encodings", () => {
    const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
    const after = screenshot(differentPng, "2026-01-01T00:00:01.000Z");
    const recorded = comparePngScreenshots(
      compareWebScreenshotsInputSchema.parse({
        before: webScreenshotSchema.parse(before.normalized_result).artifact,
        after: webScreenshotSchema.parse(after.normalized_result).artifact,
        include_diff_image: true,
      }),
    );
    if (recorded.status !== "different") throw new Error("Expected a change");
    const withRegions = (result: object, includeDiffImage = true) => {
      const base = comparison(before, after, "different");
      return createEvidence(unknownTarget("not-observed"), browserProvider, {
        predicateType: "rea.web-screenshot-diff",
        operation: "compare_web_screenshots",
        parameters: {
          ...(base.parameters as object),
          region_cell_pixels: 16,
          max_regions: 32,
          include_diff_image: includeDiffImage,
        },
        result,
        confidence: "derived",
        authority: "analyst-inference",
      });
    };
    expect(verify(withRegions(recorded), [before, after]).status).toBe("fail");
    const reencoded = createWebScreenshotArtifact(
      pngFromIdat(1, 1, 6, deflateSync(Buffer.from([0, 255, 0, 0, 255]))),
    );
    expect(
      verify(withRegions({ ...recorded, diff_image: reencoded }), [
        before,
        after,
      ]).status,
    ).toBe("fail");
    const wrongImage = webScreenshotSchema.parse(
      before.normalized_result,
    ).artifact;
    expect(
      verify(withRegions({ ...recorded, diff_image: wrongImage }), [
        before,
        after,
      ]).claims.items[0]?.status,
    ).toBe("unknown");
    expect(
      verify(withRegions(recorded, false), [before, after]).claims.items[0]
        ?.status,
    ).toBe("unknown");
    const { diff_image: _image, ...missingImage } = recorded;
    expect(
      verify(withRegions(missingImage), [before, after]).claims.items[0]
        ?.status,
    ).toBe("unknown");
    const moved = {
      ...recorded,
      changed_regions: {
        ...recorded.changed_regions!,
        items: [{ ...recorded.changed_regions!.items[0]!, width: 2 }],
      },
    };
    const [claim] = verify(withRegions(moved), [before, after]).claims.items;
    expect(claim?.status).toBe("unknown");
    expect(claim?.limitations).toContain(
      "Retained screenshot pixels do not corroborate the recorded comparison.",
    );
    const base = comparison(before, after, "different");
    const unsettled = createEvidence(
      unknownTarget("not-observed"),
      browserProvider,
      {
        predicateType: "rea.web-screenshot-diff",
        operation: "compare_web_screenshots",
        parameters: base.parameters as object,
        result: moved,
        confidence: "derived",
        authority: "analyst-inference",
      },
    );
    const [unsettledClaim] = verify(unsettled, [before, after]).claims.items;
    expect(unsettledClaim?.status).toBe("unknown");
    expect(unsettledClaim?.limitations).toContain(
      "Recorded changed regions cannot be replayed: the comparison does not record region_cell_pixels.",
    );
  });

  it.each([
    ["invalid signature", "bm90LWEtcG5n", "Invalid PNG signature"],
    ["preset dictionary", dictionaryPng, "Invalid PNG image data"],
  ])(
    "preserves other claims when retained PNG bytes cannot be decoded (%s)",
    (_defect, bytes, reason) => {
      const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
      const after = screenshot(bytes, "2026-01-01T00:00:01.000Z");
      const independent = screenshot(samePng, "2026-01-01T00:00:02.000Z");
      const unreadable = comparison(before, after, "identical");
      const readable = comparison(before, independent, "identical");
      const spec = specification(unreadable);
      const result = verifyReconstruction(
        {
          ...spec,
          claims: [
            ...spec.claims,
            { ...specification(readable).claims[0], claim_id: "independent" },
          ],
        },
        createEvidenceBundle([
          before,
          after,
          independent,
          unreadable,
          readable,
        ]),
      );

      expect(result.claims.items).toMatchObject([
        { claim_id: "independent", status: "pass" },
        {
          claim_id: "viewport",
          status: "unknown",
          limitations: [
            `Retained screenshot comparison could not be replayed: ${reason}`,
          ],
        },
      ]);
    },
  );
});

it("replays automatic and selected regions together with nondefault controls", () => {
  const before = screenshot(beforePng, "2026-01-01T00:00:00.000Z");
  const after = screenshot(differentPng, "2026-01-01T00:00:01.000Z");
  const regions = [{ x: 0, y: 0, width: 1, height: 1 }];
  const result = comparePngScreenshots(
    compareWebScreenshotsInputSchema.parse({
      before: webScreenshotSchema.parse(before.normalized_result).artifact,
      after: webScreenshotSchema.parse(after.normalized_result).artifact,
      regions,
      region_cell_pixels: 4,
      max_regions: 1,
      include_diff_image: true,
    }),
  );
  const base = comparison(before, after, "different");
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    browserProvider,
    {
      predicateType: "rea.web-screenshot-diff",
      operation: "compare_web_screenshots",
      parameters: {
        ...(base.parameters as object),
        regions,
        region_cell_pixels: 4,
        max_regions: 1,
        include_diff_image: true,
      },
      result,
      confidence: "derived",
      authority: "analyst-inference",
    },
  );
  const replayed = verify(evidence, [before, after]);
  expect(replayed.status).toBe("fail");
  expect(replayed.claims.items[0]).toMatchObject({
    status: "fail",
    observed_status: "changed",
  });
});
