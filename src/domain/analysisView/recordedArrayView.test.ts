import { UNKNOWN_EVIDENCE_SUBJECT } from "../../../tests/fixtures/evidenceSubject.js";
import { unknownTarget } from "../targetIdentity.js";
import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import { MAX_JSON_DEPTH, type JsonValue } from "../jsonValue.js";
import { projectAnalysisError } from "../analysisErrorProjection.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";

const nested = (levels: number): JsonValue => {
  let value: JsonValue = "leaf";
  for (let index = 0; index < levels; index += 1) value = { child: value };
  return value;
};

const parent = (
  parameters: JsonValue,
  row: JsonValue = "row",
): AnalysisViewParent => ({
  predicateType: "rea.analysis",
  evidenceId: `ev_${"b".repeat(64)}`,
  operation: "xrefs",
  normalizedResult: ["0x10"],
  rawResult: { values: [row] },
  sealedResult: true,
  provider: { id: "fixture", name: "Fixture", version: "1" },
  artifact: null,
  subject: UNKNOWN_EVIDENCE_SUBJECT,
  parameters,
  limitations: [],
});

const project = (source: AnalysisViewParent) =>
  projectAnalysisView(
    source,
    analysisViewRequestSchema.parse({
      kind: "recorded-array",
      path: ["values"],
      offset: 0,
      limit: 1,
    }),
  );

it("omits parent parameters that would exceed Evidence depth by one level", () => {
  const parameters = nested(MAX_JSON_DEPTH - 1);
  const admitted = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "xrefs",
      parameters,
      result: ["0x10"],
      rawResult: { values: ["row"] },
    },
  );
  expect(JSON.stringify(admitted.parameters)).toBe(JSON.stringify(parameters));
  const projected = project(parent(parameters));
  if (!projected.ok) throw projected.error;
  expect(projected.value).toMatchObject({
    kind: "recorded-array",
    source_parameters: null,
    rows: ["row"],
  });
  expect(projected.value.limitations.join("\n")).toContain("JSON depth");
  expect(() =>
    createEvidence(
      unknownTarget("not-observed"),
      { id: "view", name: "View", version: "1" },
      {
        operation: "inspect_analysis_view",
        parameters: { parent_evidence_id: admitted.evidence_id },
        result: projected.value,
        rawResult: null,
      },
    ),
  ).not.toThrow();
});

it("keeps parameters that still fit one level below the Evidence root", () => {
  const parameters = nested(MAX_JSON_DEPTH - 2);
  const projected = project(parent(parameters));
  if (!projected.ok) throw projected.error;
  if (projected.value.kind !== "recorded-array")
    throw new Error("expected a recorded-array page");
  expect(JSON.stringify(projected.value.source_parameters)).toBe(
    JSON.stringify(parameters),
  );
});

it("returns a typed depth refusal instead of throwing when a row cannot be nested", () => {
  const projected = project(parent({}, nested(MAX_JSON_DEPTH - 1)));
  if (projected.ok) throw new Error("expected a depth refusal");
  const error = projectAnalysisError(projected.error);
  expect(error).toMatchObject({
    code: "resource_constraint",
    details: { reported_limits: { maximum_json_depth: MAX_JSON_DEPTH } },
    remediation: {
      action: expect.stringContaining(
        "Only the requested view projection was refused; the completed parent Evidence record remains available.",
      ),
    },
  });
  expect(error.remediation.action).not.toContain(
    "does not leave a completed report or Evidence record",
  );
});

it("keeps an exact-fit row and refuses one extra byte without losing the parent", () => {
  const probe = project(parent({}, ""));
  if (!probe.ok) throw probe.error;
  const row = "x".repeat(
    ANALYSIS_VIEW_PAGE_BYTES - Buffer.byteLength(JSON.stringify(probe.value)),
  );
  const exact = project(parent({}, row));
  if (!exact.ok) throw exact.error;
  expect(Buffer.byteLength(JSON.stringify(exact.value))).toBe(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(exact.value).toMatchObject({ source_parameters: {}, rows: [row] });

  const projected = project(parent({}, row + "x"));
  if (projected.ok) throw new Error("expected a page-size refusal");
  const error = projectAnalysisError(projected.error);
  expect(error.remediation.action).toContain(
    "Only the requested view projection was refused; the completed parent Evidence record remains available.",
  );
  expect(error.remediation.action).not.toContain(
    "does not leave a completed report or Evidence record",
  );
});

it("keeps the full parameters on an exact-fit empty page", () => {
  const empty = (query: string) =>
    project({ ...parent({ query }), rawResult: { values: [] } });
  const probe = empty("");
  if (!probe.ok) throw probe.error;
  const query = "x".repeat(
    ANALYSIS_VIEW_PAGE_BYTES - Buffer.byteLength(JSON.stringify(probe.value)),
  );
  const exact = empty(query);
  if (!exact.ok) throw exact.error;
  expect(exact.value).toMatchObject({ source_parameters: { query }, rows: [] });
  const over = empty(query + "x");
  if (!over.ok) throw over.error;
  expect(over.value).toMatchObject({ source_parameters: null, rows: [] });
});

it("stops before a later row exceeds the output Evidence depth", () => {
  const source = parent({});
  const first = nested(MAX_JSON_DEPTH - 3);
  const tooDeep = nested(MAX_JSON_DEPTH - 2);
  const projected = projectAnalysisView(
    { ...source, rawResult: { values: [first, tooDeep, "later"] } },
    analysisViewRequestSchema.parse({
      kind: "recorded-array",
      path: ["values"],
      offset: 0,
      limit: 3,
    }),
  );
  if (!projected.ok) throw projected.error;
  if (projected.value.kind !== "recorded-array")
    throw new Error("expected a recorded-array page");
  expect(projected.value.coverage).toMatchObject({
    examined: 1,
    total: 3,
    next_offset: 1,
  });
  expect(JSON.stringify(projected.value.rows)).toBe(JSON.stringify([first]));
});
