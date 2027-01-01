import { expect, it } from "vitest";
import {
  PAGED_TEXTS,
  readProjectedPages,
} from "../../../tests/support/viewPages.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import {
  NATIVE_FUNCTION_MATCHING_PREDICATE,
  nativeFunctionMatchingSchema,
  type NativeFunctionMatching,
} from "../native/functionMatching.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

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

it("keeps every match and filtered function across byte-bounded pages", () => {
  const report = buildReport(
    PAGED_TEXTS.map((text) => ({
      name: `fn_${text}`,
      reason: `reason_${text}`,
    })),
  );
  const parent = makeParent(report);
  const read = (
    collection: "matches" | "functions",
    fields?: readonly string[],
  ) =>
    readProjectedPages(
      parent,
      { kind: "function-matches", collection, states: ["only_left"], fields },
      "items",
    );
  expect(read("matches")).toMatchObject(
    report.matches.map(({ match_id, reason }) => ({
      match_id,
      state: "only_left",
      left_count: 1,
      right_count: 0,
      reason,
    })),
  );
  expect(read("matches", ["reason", "left", "right"])).toMatchObject(
    report.matches.map(({ left, right, reason }) => ({ left, right, reason })),
  );
  expect(read("functions")).toMatchObject(
    report.matches.map(({ match_id, left }, source_index) => ({
      match_id,
      side: "left",
      source_index,
      address: left[0]!.address,
      name: left[0]!.name,
    })),
  );
});

it("selects nothing for an empty filter and keeps byte-sources paging", () => {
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
    coverage: { total: 0 },
  });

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
