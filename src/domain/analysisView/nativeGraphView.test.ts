import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import type { JsonValue } from "../jsonValue.js";
import { nativeCallGraphSchema } from "../native/nativeCallGraph.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectNativeGraphRows } from "./nativeGraphView.js";

it("rolls back interned messages from a rejected row so page 0 never leaks them", () => {
  const lim0 = `lim_0_${"a".repeat(200)}`;
  const lim1 = `lim_1_${"b".repeat(1_200)}`;
  const graph = nativeCallGraphSchema.parse({
    graph: {
      "0": [
        {
          address: "0x1000",
          status: "ok",
          calls: ["0x1010"],
          relationship_coverage: { status: "complete" },
          limitations: [lim0],
        },
        {
          address: "0x1010",
          status: "ok",
          calls: [],
          relationship_coverage: { status: "complete" },
          limitations: [lim1],
        },
      ],
    },
    limitations: [],
  });
  const envelope = {
    pad: "p".repeat(ANALYSIS_VIEW_PAGE_BYTES - 900),
  } as unknown as JsonValue;

  const page0 = projectNativeGraphRows(
    graph,
    { offset: 0, limit: 64 },
    envelope,
  );
  expect(page0.total).toBe(2);
  expect(page0.items.messages).toEqual([lim0]);
  expect(page0.items.rows).toEqual([
    {
      level: "0",
      source_index: 0,
      address: "0x1000",
      status: "ok",
      calls: ["0x1010"],
      relationship_coverage: { status: "complete" },
      limitation_ids: [0],
    },
  ]);

  const page1 = projectNativeGraphRows(
    graph,
    { offset: 1, limit: 64 },
    envelope,
  );
  expect(page1.total).toBe(2);
  expect(page1.items.messages).toEqual([lim1]);
  expect(page1.items.rows).toEqual([
    {
      level: "0",
      source_index: 1,
      address: "0x1010",
      status: "ok",
      calls: [],
      relationship_coverage: { status: "complete" },
      limitation_ids: [0],
    },
  ]);
});

it("preserves empty-level rows and counts total across byte-split pages", () => {
  const graph = nativeCallGraphSchema.parse({
    graph: {
      "0": [
        {
          address: "0x2000",
          status: "ok",
          calls: ["x".repeat(400)],
          relationship_coverage: { status: "complete" },
        },
      ],
      "1": [],
      "2": [
        {
          address: "0x2020",
          status: "error",
          error: {
            code: "execution_failure",
            category: "execution_failure",
            message: "failed",
            retryable: false,
            remediation: { action: "Inspect manually" },
          },
        },
      ],
    },
    limitations: [],
  });
  const envelope = {
    pad: "q".repeat(ANALYSIS_VIEW_PAGE_BYTES - 645),
  } as unknown as JsonValue;

  const page0 = projectNativeGraphRows(
    graph,
    { offset: 0, limit: 64 },
    envelope,
  );
  expect(page0.total).toBe(3);
  expect(page0.items.rows.map((row) => [row.level, row.source_index])).toEqual([
    ["0", 0],
  ]);

  const page1 = projectNativeGraphRows(
    graph,
    { offset: 1, limit: 64 },
    envelope,
  );
  expect(page1.total).toBe(3);
  expect(page1.items.rows).toEqual([
    { level: "1", source_index: null, status: "empty-level" },
    {
      level: "2",
      source_index: 0,
      address: "0x2020",
      status: "error",
      error: {
        code: "execution_failure",
        category: "execution_failure",
        message: "failed",
        retryable: false,
        remediation: { action: "Inspect manually" },
      },
    },
  ]);

  const pastEnd = projectNativeGraphRows(
    graph,
    { offset: 10, limit: 64 },
    envelope,
  );
  expect(pastEnd).toEqual({
    items: { type: "graph-nodes", messages: [], rows: [] },
    total: 3,
  });
});

it("keeps unavailable result-limitations and past-end native-context coverage intact", () => {
  const ev = createEvidence(
    { kind: "unknown", reason: "not-observed" },
    { id: "nobs-unit", name: "Native Obs Unit", version: "1" },
    {
      predicateType: "rea.analysis",
      operation: "procedure_callees",
      parameters: { procedure: "0x1000" },
      result: ["0x1010"],
      limitations: ["unit caveat"],
    },
  );
  const parent = {
    predicateType: ev.predicate_type,
    evidenceId: ev.evidence_id,
    operation: ev.operation,
    normalizedResult: ev.normalized_result,
    parameters: ev.parameters,
    provider: ev.provider,
    analysisProfile: ev.analysis_profile,
    authority: ev.authority,
    environment: ev.environment,
    subject: ev.subject,
    limitations: ev.limitations,
  };
  const unavailable = projectAnalysisView(parent, {
    kind: "native-context",
    facet: "result-limitations",
    offset: 0,
    limit: 64,
  });
  if (!unavailable.ok) throw unavailable.error;
  expect(unavailable.value).toMatchObject({
    kind: "native-context",
    facet: "result-limitations",
    items: { type: "result-limitations", rows: null },
    coverage: {
      status: "unavailable",
      examined: 0,
      total: null,
      next_offset: null,
      exhausted: false,
    },
  });

  const pastEnd = projectAnalysisView(parent, {
    kind: "native-context",
    facet: "limitations",
    offset: 10,
    limit: 64,
  });
  if (!pastEnd.ok) throw pastEnd.error;
  expect(pastEnd.value).toMatchObject({
    kind: "native-context",
    facet: "limitations",
    items: { type: "limitations", rows: [] },
    coverage: {
      status: "empty",
      examined: 0,
      total: 1,
      next_offset: null,
      exhausted: true,
    },
  });
});
