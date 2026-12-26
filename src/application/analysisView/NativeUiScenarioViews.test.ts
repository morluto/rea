import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  nativeUiEvidence,
  nativeUiScenario,
} from "../../../tests/fixtures/nativeUiScenario.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../domain/analysisView/analysisViewResult.js";
import type { Evidence } from "../../domain/evidence.js";
import { inspectAnalysisView } from "./AnalysisViewService.js";

const page = { kind: "native-ui-scenario" };
const summary = { kind: "summary" };
const project = async (parent: Evidence, view: unknown) => {
  const result = await inspectAnalysisView(
    {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view,
    },
    () => parent,
  );
  if (!result.ok) throw result.error;
  return analysisViewResultSchema.parse(result.value.normalized_result);
};

it("separates recorded outcomes from incomplete observations and repeated snapshots", async () => {
  const report = nativeUiScenario(3, 1);
  const partial = {
    ...report.initial,
    truncated: true,
    gaps: ["Private gap"],
  };
  const [first, second, third] = report.steps;
  if (!first || !second || !third) throw new Error("Missing fixture steps");
  first.after = partial;
  second.before = partial;
  second.outcome = "failed";
  second.reason = "Private reason";
  third.outcome = "cancelled";
  third.after = null;
  const parent = nativeUiEvidence(report);
  const result = await project(parent, summary);
  expect(result).toMatchObject({
    summary: {
      steps: { total: 3, completed: 1, failed: 1, cancelled: 1 },
      first_unsuccessful_step_index: 1,
      first_incomplete_step_index: 0,
      initial: { node_count: 1, screenshot_available: false },
      after_snapshots: {
        available: 2,
        truncated: 1,
        gap_count: 1,
        screenshots: 0,
      },
    },
    limitations: ["Parent limitation", "Recorded capture limitation"],
    screenshot_requested: false,
  });
  const last = await project(parent, { ...page, offset: 1, limit: 2 });
  expect(last).toMatchObject({
    items: [
      {
        index: 1,
        outcome: "failed",
        before: { truncated: true, gap_count: 1 },
      },
      { index: 2, outcome: "cancelled", after: null },
    ],
    coverage: { total: 3, examined: 2, exhausted: true, next_offset: null },
  });
  expect(JSON.stringify([result, last])).not.toContain("Private");
});

it("keeps a completed outcome when its after snapshot is unavailable", async () => {
  const report = nativeUiScenario(1);
  const step = report.steps[0]!;
  step.index = 17;
  step.after = null;
  const parent = nativeUiEvidence(report);
  expect(await project(parent, summary)).toMatchObject({
    summary: {
      steps: { completed: 1 },
      first_unsuccessful_step_index: null,
      first_incomplete_step_index: 17,
    },
  });
  expect(await project(parent, page)).toMatchObject({
    items: [{ index: 17, outcome: "completed", after: null }],
  });
});

it("keeps screenshot availability without the image, action input or accessibility data", async () => {
  const report = nativeUiScenario(1, 1);
  const base64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jv4sAAAAASUVORK5CYII=";
  report.initial.screenshot = {
    mime_type: "image/png",
    base64,
    width: 1,
    height: 1,
    sha256: createHash("sha256")
      .update(Buffer.from(base64, "base64"))
      .digest("hex"),
  };
  report.steps[0]!.kind = "key-entry";
  const parent = nativeUiEvidence(report, "capture_native_ui_scenario", true);
  const result = await project(parent, page);
  expect(result).toMatchObject({
    screenshot_requested: true,
    items: [
      {
        action: "key-entry",
        before: { node_count: 1, screenshot_available: true },
        after: { node_count: 1, screenshot_available: true },
      },
    ],
  });
  const compact = await project(parent, summary);
  expect(compact).toMatchObject({
    summary: {
      first_incomplete_step_index: null,
      after_snapshots: { screenshots: 1 },
    },
  });
  expect(JSON.stringify([compact, result])).not.toMatch(
    /Private|AXButton|iVBOR/,
  );
});

it("keeps the initial observation for an empty recording and exhausts empty pages", async () => {
  const parent = nativeUiEvidence(nativeUiScenario(0));
  expect(await project(parent, summary)).toMatchObject({
    summary: {
      steps: { total: 0 },
      initial: { node_count: 0 },
      first_unsuccessful_step_index: null,
      first_incomplete_step_index: null,
    },
  });
  for (const offset of [0, 3])
    expect(await project(parent, { ...page, offset })).toMatchObject({
      items: [],
      coverage: {
        status: "empty",
        total: 0,
        next_offset: null,
        exhausted: true,
      },
    });
});

it("bounds large pages including provenance and continues at the first omitted step", async () => {
  const count = 5000;
  const parent = nativeUiEvidence(nativeUiScenario(count));
  const first = await project(parent, { ...page, limit: count });
  if (first.kind !== "native-ui-scenario")
    throw new Error("Expected step page");
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(first.items.length).toBeGreaterThan(0);
  expect(first.items.length).toBeLessThan(count);
  expect(first.byte_limited).toBe(true);
  expect(first.coverage.next_offset).toBe(first.items.length);
  const next = await project(parent, {
    ...page,
    offset: first.coverage.next_offset,
    limit: 1,
  });
  expect(next).toMatchObject({ items: [{ index: first.items.length }] });
});

it("rejects invalid selectors, passive observations and malformed unselected steps", async () => {
  const report = nativeUiScenario(2);
  const parent = nativeUiEvidence(report);
  const invalid = { _tag: "AnalysisInputError" };
  for (const view of [
    { ...page, limit: 0 },
    { ...page, offset: -1 },
    { ...page, fields: ["nodes"] },
  ])
    await expect(project(parent, view)).rejects.toMatchObject(invalid);
  await expect(
    project(nativeUiEvidence(report, "observe_native_ui"), page),
  ).rejects.toMatchObject({ ...invalid, issues: [{ path: ["view", "kind"] }] });
  const malformed = nativeUiScenario(2);
  malformed.steps[1]!.before = {
    ...malformed.initial,
    window: { ...malformed.initial.window, pid: -1 },
  };
  await expect(
    project(nativeUiEvidence(malformed), { ...page, limit: 1 }),
  ).rejects.toMatchObject({
    ...invalid,
    issues: [
      {
        path: [
          "source",
          "normalized_result",
          "steps",
          1,
          "before",
          "window",
          "pid",
        ],
      },
    ],
  });
});

it("requires a valid target digest matching the original file subject", async () => {
  const report = nativeUiScenario(1);
  report.target_sha256 = "invalid";
  await expect(
    project(nativeUiEvidence(report), summary),
  ).rejects.toMatchObject({
    _tag: "AnalysisInputError",
    issues: [{ path: ["source", "normalized_result", "target_sha256"] }],
  });
  const mismatched = { ...report, target_sha256: "b".repeat(64) };
  await expect(
    project(nativeUiEvidence(mismatched), page),
  ).rejects.toMatchObject({
    _tag: "EvidenceIntegrityError",
  });
});

it("keeps unrecognized action text private and reports missing requested screenshots", async () => {
  const report = nativeUiScenario(1);
  report.steps[0]!.kind = "Private action";
  const parent = nativeUiEvidence(report, "capture_native_ui_scenario", true);
  expect(await project(parent, page)).toMatchObject({
    items: [{ action: null, after: { screenshot_available: false } }],
  });
  expect(await project(parent, summary)).toMatchObject({
    summary: {
      first_incomplete_step_index: 0,
      first_unsuccessful_step_index: null,
    },
  });
});
