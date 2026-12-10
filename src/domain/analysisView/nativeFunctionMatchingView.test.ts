import { expect, it } from "vitest";
import { digestCanonicalValue } from "../canonicalDigest.js";
import {
  NATIVE_FUNCTION_MATCHING_PREDICATE,
  nativeFunctionMatchingSchema,
  type NativeFunctionMatching,
} from "../native/functionMatching.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";

const LEFT_EV = `ev_${"1".repeat(64)}`;
const RIGHT_EV = `ev_${"2".repeat(64)}`;
const LEFT_BYTE_EV = `ev_${"3".repeat(64)}`;

const buildReport = (
  entries: readonly {
    readonly name: string;
    readonly reason: string;
    readonly limitations?: readonly string[];
    readonly evidenceLinks?: readonly string[];
  }[],
  byteSources?: NativeFunctionMatching["byte_sources"],
): NativeFunctionMatching => {
  const matches = entries.map((entry, idx) => {
    const member = {
      function_id: `${LEFT_EV}/${String(idx)}`,
      inventory_evidence_id: LEFT_EV,
      source_index: idx,
      address: `0x${(0x1000 + idx * 0x10).toString(16)}`,
      name: entry.name,
      body_sha256: null,
      structural_candidate_sha256: null,
      body_bytes: null,
      dossier_evidence_id: null,
      evidence_links: [...(entry.evidenceLinks ?? [LEFT_EV])],
      limitations: [...(entry.limitations ?? [])],
    };
    const state = "only_left" as const;
    const basis = null;
    const match_id = `match_${digestCanonicalValue({
      state,
      basis,
      left: [member.function_id],
      right: [],
    })}`;
    return {
      match_id,
      state,
      basis,
      left: [member],
      right: [],
      reason: entry.reason,
      compare_functions_input: null,
    };
  });
  return nativeFunctionMatchingSchema.parse({
    left: {
      evidence_id: LEFT_EV,
      sha256: "1".repeat(64),
      functions: entries.length,
    },
    right: { evidence_id: RIGHT_EV, sha256: "2".repeat(64), functions: 0 },
    scope: "provider-observed-inputs",
    source_coverage: {
      status: entries.length === 0 ? "complete-within-inputs" : "partial",
      left_inventory_completeness: "unknown",
      right_inventory_completeness: "unknown",
      left_byte_fingerprints: 0,
      right_byte_fingerprints: 0,
      left_structural_candidates: 0,
      right_structural_candidates: 0,
    },
    summary: {
      matched: 0,
      only_left: entries.length,
      only_right: 0,
      unresolved: 0,
    },
    matches,
    limitations: [],
    ...(byteSources === undefined
      ? {}
      : { byte_sources: byteSources, byte_sources_count: byteSources.length }),
  });
};

const makeParent = (report: NativeFunctionMatching): AnalysisViewParent => ({
  predicateType: NATIVE_FUNCTION_MATCHING_PREDICATE,
  evidenceId: `ev_${"a".repeat(64)}`,
  operation: "match_native_functions",
  normalizedResult: report,
  limitations: [],
});

const collectAllPages = (
  parent: AnalysisViewParent,
  collection: "matches" | "functions",
  options: {
    readonly fields?: readonly string[];
    readonly states?: readonly (
      | "matched"
      | "only_left"
      | "only_right"
      | "unresolved"
    )[];
    readonly limit?: number;
  } = {},
  enforceByteBudget = true,
) => {
  const items: unknown[] = [];
  const offsets: Array<number | null> = [];
  const pageSizes: number[] = [];
  const pageBytes: number[] = [];
  let next: number | null = 0;
  const limit = options.limit ?? 64;
  while (next !== null) {
    const projected = projectAnalysisView(
      parent,
      analysisViewRequestSchema.parse({
        kind: "function-matches",
        collection,
        ...(options.fields === undefined
          ? {}
          : { fields: [...options.fields] }),
        ...(options.states === undefined
          ? {}
          : { states: [...options.states] }),
        offset: next,
        limit,
      }),
    );
    if (!projected.ok) throw projected.error;
    const result = projected.value;
    if (result.kind !== "function-matches")
      throw new Error("Expected function-matches page");
    expect(result.view_digest).toMatch(/^[a-f0-9]{64}$/u);
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (enforceByteBudget)
      expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    expect(result.items.length).toBeGreaterThan(0);
    items.push(...result.items);
    pageSizes.push(result.items.length);
    pageBytes.push(bytes);
    next = result.coverage.next_offset;
    offsets.push(next);
    expect(offsets.length).toBeLessThanOrEqual(64);
  }
  return { items, offsets, pageSizes, pageBytes };
};

it("splits matches and filtered functions pages under ANALYSIS_VIEW_PAGE_BYTES including view_digest", () => {
  const entries = Array.from({ length: 16 }, (_, index) => ({
    name: `fn_${String(index)}_${"a".repeat(90_000)}`,
    reason: `reason_${String(index)}_${"b".repeat(90_000)}`,
  }));
  const parent = makeParent(buildReport(entries));

  const matches = collectAllPages(parent, "matches", {
    fields: ["reason", "left", "right"],
  });
  expect(matches.offsets.length).toBeGreaterThan(1);
  expect(matches.items).toHaveLength(16);

  const fns = collectAllPages(parent, "functions", {
    states: ["only_left"],
    fields: ["name", "address"],
  });
  expect(fns.offsets.length).toBeGreaterThan(1);
  expect(fns.items).toHaveLength(16);
  expect(fns.items.map((item) => (item as { name: string }).name)).toEqual(
    entries.map((entry) => entry.name),
  );
});

it("returns an oversized match or function row alone and continues across [1, 2, null]", () => {
  const entries = [
    { name: "head", reason: "r_head" },
    {
      name: `big_${"x".repeat(1_200_000)}`,
      reason: `r_${"y".repeat(1_200_000)}`,
    },
    { name: "tail", reason: "r_tail" },
  ];
  const parent = makeParent(buildReport(entries));
  const matches = collectAllPages(parent, "matches", {}, false);
  expect(matches.offsets).toEqual([1, 2, null]);
  expect(matches.items).toHaveLength(3);
  expect(matches.pageSizes[1]).toBe(1);
  expect(matches.pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
  expect(matches.pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(matches.pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);

  const fns = collectAllPages(parent, "functions", {}, false);
  expect(fns.offsets).toEqual([1, 2, null]);
  expect(fns.items.map((item) => (item as { name: string }).name)).toEqual(
    entries.map((entry) => entry.name),
  );
  expect(fns.pageSizes[1]).toBe(1);
  expect(fns.pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
  expect(fns.pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(fns.pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
});

it("keeps empty filters, past-end pages, and byte-sources behavior intact", () => {
  const report = buildReport(
    [
      {
        name: "fn0",
        reason: "only_left",
        evidenceLinks: [LEFT_EV, LEFT_BYTE_EV],
      },
    ],
    [
      {
        side: "left",
        evidence_id: LEFT_EV,
        limitations: Array.from({ length: 40 }, () => "l".repeat(15_000)),
      },
      {
        side: "left",
        evidence_id: LEFT_BYTE_EV,
        limitations: Array.from({ length: 40 }, () => "r".repeat(15_000)),
      },
    ],
  );
  const parent = makeParent(report);

  const emptyFilter = projectAnalysisView(parent, {
    kind: "function-matches",
    collection: "functions",
    states: [],
    offset: 0,
    limit: 64,
  });
  if (!emptyFilter.ok) throw emptyFilter.error;
  expect(emptyFilter.value).toMatchObject({
    kind: "function-matches",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 0,
      next_offset: null,
      exhausted: true,
    },
  });

  const pastEnd = projectAnalysisView(parent, {
    kind: "function-matches",
    collection: "matches",
    offset: 10,
    limit: 64,
  });
  if (!pastEnd.ok) throw pastEnd.error;
  expect(pastEnd.value).toMatchObject({
    kind: "function-matches",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 1,
      next_offset: null,
      exhausted: true,
    },
  });

  // Verify byte-sources keeps its dedicated byte_limited page contract unchanged
  const byteSources = projectAnalysisView(parent, {
    kind: "function-matches",
    collection: "byte-sources",
    offset: 0,
    limit: 64,
  });
  if (!byteSources.ok) throw byteSources.error;
  expect(byteSources.value).toMatchObject({
    kind: "function-matches",
    byte_limited: true,
    coverage: { examined: 1, total: 2, next_offset: 1, exhausted: false },
  });
});
