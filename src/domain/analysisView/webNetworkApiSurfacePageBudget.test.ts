import { describe, expect, it } from "vitest";
import { analysisViewCaptureFixture } from "../../../tests/fixtures/analysisView.js";
import type { WebNetworkCaptureRecord } from "../webNetworkCapture.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const captureParent = (
  records: readonly WebNetworkCaptureRecord[],
): AnalysisViewParent => {
  const capture = analysisViewCaptureFixture();
  capture.records = [...records];
  capture.total_records = records.length;
  return {
    predicateType: "rea.analysis",
    evidenceId: `ev_${"a".repeat(64)}`,
    operation: "inspect_web_network_capture",
    normalizedResult: capture,
    limitations: [],
    parameters: { sensitive_value_count: 0 },
  };
};

const postRecord = (ordinal: number, url: string): WebNetworkCaptureRecord => {
  const template = analysisViewCaptureFixture().records[0]!;
  return {
    ...template,
    ordinal,
    limitations: [],
    reported: {
      request: { method: "POST", url },
      response: { status: 201, content: { mimeType: "text/plain" } },
    },
  };
};

describe("webNetworkApiSurfaceView page byte budget boundaries", () => {
  it("reports empty coverage for zero groups and past-end offsets", () => {
    const emptyRes = projectAnalysisView(captureParent([]), {
      kind: "api-surface",
      offset: 0,
      limit: 10,
    });
    if (!emptyRes.ok || emptyRes.value.kind !== "api-surface")
      throw new Error("Expected empty api-surface view");
    expect(emptyRes.value.groups).toEqual([]);
    expect(emptyRes.value.coverage).toEqual({
      status: "empty",
      examined: 0,
      total: 0,
      next_offset: null,
      exhausted: true,
    });

    const single = captureParent([
      postRecord(0, "https://alpha.api.test/submit"),
      postRecord(1, "https://beta.api.test/submit"),
    ]);
    const pastEnd = projectAnalysisView(single, {
      kind: "api-surface",
      offset: 5,
      limit: 10,
    });
    if (!pastEnd.ok || pastEnd.value.kind !== "api-surface")
      throw new Error("Expected past-end api-surface view");
    expect(pastEnd.value.groups).toEqual([]);
    expect(pastEnd.value.coverage).toEqual({
      status: "empty",
      examined: 0,
      total: 2,
      next_offset: null,
      exhausted: true,
    });
  });

  it("stops right before admitting a large second group when the first group leaves too little room", () => {
    const parent = captureParent([
      postRecord(0, `https://a.api.test/p/${"k".repeat(700_000)}`),
      postRecord(1, `https://b.api.test/p/${"m".repeat(400_000)}`),
      postRecord(2, "https://c.api.test/short"),
    ]);

    const firstPage = projectAnalysisView(parent, {
      kind: "api-surface",
      offset: 0,
      limit: 10,
    });
    if (!firstPage.ok || firstPage.value.kind !== "api-surface")
      throw new Error("Expected first api-surface page");
    expect(
      Buffer.byteLength(JSON.stringify(firstPage.value), "utf8"),
    ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    expect(firstPage.value.groups.map((g) => g.origin)).toEqual([
      "https://a.api.test",
    ]);
    expect(firstPage.value.coverage).toEqual({
      status: "page",
      examined: 1,
      total: 3,
      next_offset: 1,
      exhausted: false,
    });

    const secondPage = projectAnalysisView(parent, {
      kind: "api-surface",
      offset: 1,
      limit: 10,
    });
    if (!secondPage.ok || secondPage.value.kind !== "api-surface")
      throw new Error("Expected second api-surface page");
    expect(
      Buffer.byteLength(JSON.stringify(secondPage.value), "utf8"),
    ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    expect(secondPage.value.groups.map((g) => g.origin)).toEqual([
      "https://b.api.test",
      "https://c.api.test",
    ]);
    expect(secondPage.value.coverage).toEqual({
      status: "page",
      examined: 2,
      total: 3,
      next_offset: null,
      exhausted: true,
    });
  });
});
