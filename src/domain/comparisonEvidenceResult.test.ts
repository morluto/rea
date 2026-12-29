import { describe, expect, it } from "vitest";

import { readComparisonResult } from "./comparisonEvidenceResult.js";
import type { Evidence } from "./evidence.js";
import {
  functionComparisonDimensionNameSchema,
  functionComparisonResultSchema,
  NORMALIZED_VIEW_DIMENSIONS,
} from "./functionComparisonSchemas.js";

const source = `ev_${"a".repeat(64)}`;
const hash = "b".repeat(64);
const other = "c".repeat(64);

const evidence = (
  result: unknown,
  links: readonly string[] = [source],
): Evidence =>
  ({
    evidence_id: `ev_${"d".repeat(64)}`,
    evidence_links: links,
    parameters: {
      left_evidence_id: source,
      right_evidence_id: source,
      ...(typeof result === "object" &&
      result !== null &&
      "normalized_views" in result
        ? { include_normalized_views: true }
        : {}),
    },
    normalized_result: result,
  }) as unknown as Evidence;

const baseline = () => ({
  status: "unchanged" as const,
  function_match: {
    status: "matched" as const,
    method: "same-evidence" as const,
    left_name: "main",
    right_name: "main",
  },
  left_subject_sha256: hash,
  right_subject_sha256: hash,
  summary: { unchanged: 8, changed: 0, unknown: 0 },
  dimensions: functionComparisonDimensionNameSchema.options.map(
    (dimension) => ({
      dimension,
      left_count: 1,
      right_count: 1,
      evidence_links: [source, source],
      limitations: [],
      status: "unchanged" as const,
      left_digest: hash,
      right_digest: hash,
      text_delta: null,
      conclusion_kind: "derived_relationship" as const,
    }),
  ),
  changes: [],
  limitations: [],
});

const counts = {
  address_derived_identifiers: 1,
  unmasked_address_derived_identifiers: 0,
  corroborated_addresses: 1,
  visible_addresses: 0,
};
const view = (
  dimension: (typeof NORMALIZED_VIEW_DIMENSIONS)[number],
  links: readonly string[] = [source, source],
) => ({
  dimension,
  status: "unchanged" as const,
  left_digest: hash,
  right_digest: hash,
  left_count: 1,
  right_count: 1,
  text_delta: { added_lines: 0, removed_lines: 0, hunks: 0 },
  evidence_links: links,
  masking: {
    policy: "rea-address-normalized-text-v1" as const,
    provider_id: "ghidra",
    rules: [{ rule: "entry", description: "Entry address" }],
    left: counts,
    right: counts,
  },
  limitations: [],
  conclusion_kind: "derived_relationship" as const,
});
const withViews = (views: readonly unknown[]) => ({
  ...baseline(),
  normalized_views: {
    policy: "rea-address-normalized-text-v1" as const,
    views,
    limitations: [],
  },
});
const pseudocode = () => view("pseudocode_normalized");
const assembly = () => view("assembly_normalized");

const refusal = (record: Evidence) => {
  const read = readComparisonResult(record, "compare_functions");
  return read.ok ? undefined : (read.error.constraint ?? read.error.message);
};
const recorded = (
  result: unknown,
  parameters: Evidence["parameters"],
): Evidence => {
  const record = evidence(result);
  return { ...record, parameters: { ...record.parameters, ...parameters } };
};
const sameEntry = <Result extends object>(result: Result) => ({
  ...result,
  function_match: {
    status: "matched" as const,
    method: "same-entry" as const,
    entry_address: "0x401000",
    left_name: "main",
    right_name: "main",
  },
});
const changedView = () => ({
  ...pseudocode(),
  status: "changed" as const,
  right_digest: other,
  text_delta: { added_lines: 1, removed_lines: 1, hunks: 1 },
});
const bothViews = () => withViews([pseudocode(), assembly()]);
const changedDimension = () => {
  const [first, ...rest] = baseline().dimensions;
  const changed = {
    ...first!,
    status: "changed" as const,
    right_digest: other,
  };
  return {
    ...baseline(),
    status: "changed" as const,
    summary: { unchanged: 7, changed: 1, unknown: 0 },
    dimensions: [changed, ...rest],
    changes: [changed],
  };
};

describe("comparison of one source with itself", () => {
  it.each([
    ["a complete comparison", baseline()],
    ["unchanged views", bothViews()],
    ["unchanged views of one entry", sameEntry(bothViews())],
  ])("accepts %s", (_name, result) => {
    expect(refusal(evidence(result))).toBeUndefined();
  });

  it.each([
    ["a changed dimension", changedDimension()],
    ["unequal subjects", { ...baseline(), right_subject_sha256: other }],
    [
      "unequal subjects of one entry",
      sameEntry({ ...baseline(), right_subject_sha256: other }),
    ],
    [
      "unequal unchanged digests",
      {
        ...baseline(),
        dimensions: baseline().dimensions.map((dimension, index) =>
          index === 0 ? { ...dimension, right_digest: other } : dimension,
        ),
      },
    ],
    ["a changed view", withViews([changedView(), assembly()])],
    [
      "a changed view of one entry",
      sameEntry(withViews([changedView(), assembly()])),
    ],
    [
      "an unknown view with other facts",
      withViews([
        {
          ...pseudocode(),
          status: "unknown",
          right_digest: other,
          text_delta: null,
          conclusion_kind: "unresolved_branch",
        },
        assembly(),
      ]),
    ],
  ])("refuses %s", (_name, result) => {
    expect(functionComparisonResultSchema.safeParse(result).success).toBe(true);
    expect(refusal(evidence(result))).toBe("one-source-is-unchanged");
  });

  it("refuses a view that cites another closure member", () => {
    const member = `ev_${"e".repeat(64)}`;
    const candidate = withViews([
      view("pseudocode_normalized", [source, source, member]),
      assembly(),
    ]);
    expect(refusal(evidence(candidate, [source, member]))).toBe(
      "one-source-is-unchanged",
    );
  });

  it("decides from the selected sources, not the match method", () => {
    const right = `ev_${"e".repeat(64)}`;
    const candidate = sameEntry(
      withViews([
        { ...changedView(), evidence_links: [source, right] },
        { ...assembly(), evidence_links: [source, right] },
      ]),
    );
    const twoSources = {
      ...evidence(candidate, [source, right]),
      parameters: {
        left_evidence_id: source,
        right_evidence_id: right,
        include_normalized_views: true,
      },
    };
    expect(refusal(twoSources)).toBeUndefined();
  });

  it("accepts views when the sources are recorded as lists", () => {
    const listed = {
      ...evidence(bothViews()),
      parameters: {
        left_evidence_ids: [source],
        right_evidence_ids: [source],
        include_normalized_views: true,
      },
    };
    expect(refusal(listed)).toBeUndefined();
  });
});

describe("recorded view selection", () => {
  it.each(["true", null, 1])("refuses a selection of %j", (selection) => {
    expect(
      refusal(recorded(baseline(), { include_normalized_views: selection })),
    ).toBe("include_normalized_views");
  });

  it.each([
    ["max_named_symbol_code_units", [0, 1.5, "16", 2 ** 53]],
    ["max_normalized_diff_edits", [0, 1.5, "16", 2 ** 53]],
    ["normalized_diff_timeout_ms", [0, 2 ** 31]],
  ])("refuses a recorded %s of %j, or without its views", (name, values) => {
    for (const value of values)
      expect(refusal(recorded(bothViews(), { [name]: value }))).toBe(name);
    expect(refusal(recorded(baseline(), { [name]: 16 }))).toBe(name);
  });

  it("accepts each recorded allowance at its maximum with the views", () => {
    expect(
      refusal(
        recorded(bothViews(), {
          max_named_symbol_code_units: Number.MAX_SAFE_INTEGER,
          max_normalized_diff_edits: Number.MAX_SAFE_INTEGER,
          normalized_diff_timeout_ms: 2 ** 31 - 1,
        }),
      ),
    ).toBeUndefined();
  });
});

it("locates a comparison payload failure within its Evidence record", () => {
  const parsed = readComparisonResult(
    evidence({ ...baseline(), status: "changed" }),
    "compare_functions",
  );
  if (parsed.ok) throw new Error("Expected a status contradiction");
  expect(parsed.error.issuePath).toEqual(["normalized_result", "status"]);
});
