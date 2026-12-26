import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectView as project } from "../../../tests/fixtures/projectAnalysisView.js";
import { UNKNOWN_EVIDENCE_SUBJECT } from "../../../tests/fixtures/evidenceSubject.js";
import { expect, it } from "vitest";
import { freezeJsonSnapshot } from "../immutableJson.js";
import { projectAnalysisError } from "../analysisErrorProjection.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";

const rows = () => [
  {
    address: "0x10",
    value: "first",
    procedure: { external: false, thunk: false, thunk_target: null },
  },
  { address: "0x10", value: "alias" },
  { address: "0x20", value: "last" },
];
const parent = (normalizedResult: unknown): AnalysisViewParent => ({
  predicateType: "rea.analysis",
  evidenceId: `ev_${"a".repeat(64)}`,
  operation: "search_procedures",
  normalizedResult,
  sealedResult: true,
  provider: { id: "fixture", name: "Fixture", version: "1" },
  artifact: null,
  subject: UNKNOWN_EVIDENCE_SUBJECT,
  parameters: { pattern: "a", mode: "literal", case_sensitive: false },
  limitations: ["Provider discovery is partial."],
});
it("pages exact source order and same-address alternatives, with selectable fields and stable row identity", () => {
  const original = rows();
  const source = parent(freezeJsonSnapshot(original));
  const selected = project(source, {
    kind: "native-inventory",
    offset: 0,
    limit: 2,
    fields: ["value", "address", "value"],
  });
  if (selected.kind !== "native-inventory")
    throw new Error("Expected row page");
  expect(selected.rows).toEqual([
    { source_index: 0, record: { address: "0x10", value: "first" } },
    { source_index: 1, record: { address: "0x10", value: "alias" } },
  ]);
  expect(selected.coverage).toMatchObject({
    total: 3,
    next_offset: 2,
    exhausted: false,
  });
  expect(selected.view).toMatchObject({
    fields: ["value", "address", "value"],
  });
  const complete = [0, 2].flatMap((offset) => {
    const page = project(source, {
      kind: "native-inventory",
      offset,
      limit: 2,
    });
    if (page.kind !== "native-inventory") throw new Error("Expected row page");
    return page.rows.map((row) => row.record);
  });
  expect(complete).toEqual(original);
  expect(source.normalizedResult).toEqual(original);
});

it("binds provenance to the current parent when its inventory facts were already viewed", () => {
  const source = parent(freezeJsonSnapshot(rows()));
  project(source, { kind: "summary" });
  const next = project(
    {
      ...source,
      evidenceId: `ev_${"b".repeat(64)}`,
      provider: { id: "other", name: "Other", version: null },
    },
    { kind: "native-inventory", limit: 1 },
  );
  expect(next).toMatchObject({
    parent_evidence_id: `ev_${"b".repeat(64)}`,
    source_provider: { id: "other", name: "Other", version: null },
    source_parameters: source.parameters,
    artifact: null,
    limitations: [],
  });
  const summary = project(source, { kind: "summary" });
  expect(summary.limitations).toEqual(source.limitations);
});

it("projects normalized inventory rows while retaining caller metadata in Evidence", () => {
  const original = [{ ...rows()[0]!, caller_metadata: { label: "keep me" } }];
  const source = parent(freezeJsonSnapshot(original));
  const page = project(source, { kind: "native-inventory", limit: 1 });
  expect(page).toMatchObject({
    rows: [{ source_index: 0, record: rows()[0] }],
  });
  expect(source.normalizedResult).toEqual(original);
  expect(source.normalizedResult).toMatchObject([
    { caller_metadata: { label: "keep me" } },
  ]);
});

it("revalidates mutable and shallow-frozen arrays despite a forged sealing flag", () => {
  for (const shallowFreeze of [false, true]) {
    const values: unknown[] = rows();
    if (shallowFreeze) Object.freeze(values);
    const source = parent(values);
    project(source, { kind: "native-inventory", limit: 1 });
    Object.assign(values[0] as object, { value: 123 });
    expect(() => project(source, { kind: "summary" })).toThrow(
      expect.objectContaining({
        _tag: "AnalysisInputError",
        issues: [
          expect.objectContaining({
            path: ["source", "normalized_result", 0, "value"],
            reason: "invalid_type",
          }),
        ],
      }),
    );
  }
});

it("does not use names validation as proof of the stricter string observation format", () => {
  const source = parent(
    freezeJsonSnapshot([
      {
        address: "0x10",
        value: "x",
        string: { encoding: "", termination: "missing", byte_length: 1 },
      },
    ]),
  );
  project(source, { kind: "summary" });
  expect(() =>
    project({ ...source, operation: "list_strings" }, { kind: "summary" }),
  ).toThrow(
    expect.objectContaining({
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({
          path: ["source", "normalized_result", 0, "string", "encoding"],
          reason: "out_of_range",
        }),
      ],
    }),
  );
});

it("preserves string display and decoding facts, while empty results retain unknown discovery coverage", () => {
  const original = [
    {
      address: "0x10",
      value: "native display",
      provider_value: "original display",
      decoding: { available: false as const, reason: "not decoded" },
      string: {
        encoding: "native",
        encoding_status: "inferred" as const,
        termination: "missing" as const,
        byte_length: 8,
      },
    },
  ];
  const page = project(
    { ...parent(freezeJsonSnapshot(original)), operation: "list_strings" },
    { kind: "native-inventory" },
  );
  if (page.kind !== "native-inventory") throw new Error("Expected row page");
  expect(page.rows.map((row) => row.record)).toEqual(original);
  const selected = project(
    { ...parent(freezeJsonSnapshot(original)), operation: "list_strings" },
    { kind: "native-inventory", fields: ["value"] },
  );
  if (selected.kind !== "native-inventory")
    throw new Error("Expected selected row page");
  expect(selected.rows[0]?.record).toEqual({
    address: original[0]!.address,
    value: original[0]!.value,
    string: original[0]!.string,
    decoding: original[0]!.decoding,
  });
  const empty = parent(freezeJsonSnapshot([]));
  const summary = project(empty, { kind: "summary" });
  expect(summary).toMatchObject({
    artifact: null,
    summary: { row_count: 0, discovery_coverage: "unknown" },
  });
  expect(summary.unknowns.length).toBeGreaterThan(0);
  expect(
    project(empty, { kind: "native-inventory", offset: 2, fields: [] })
      .coverage,
  ).toMatchObject({ status: "empty", total: 0, exhausted: true });
});

it("bounds aliases separately and rejects invalid source rows", () => {
  const original = rows();
  const source = parent(
    freezeJsonSnapshot([
      {
        ...original[0],
        matched_aliases: ["x".repeat(600_000), "y".repeat(600_000)],
      },
    ]),
  );
  const view = { kind: "native-inventory-aliases", source_index: 0, limit: 2 };
  const page = project(source, view);
  if (
    page.kind !== "native-inventory-aliases" ||
    page.coverage?.next_offset == null
  )
    throw new Error("Missing alias continuation");
  expect(page.view).toMatchObject(view);
  expect(page.coverage).toMatchObject({
    examined: 1,
    total: 2,
    exhausted: false,
    next_offset: 1,
  });
  expect(page.items.aliases).toEqual([
    { alias_index: 0, name: "x".repeat(600_000) },
  ]);
  const next = project(source, { ...view, offset: page.coverage.next_offset });
  expect(next).toMatchObject({
    items: { aliases: [{ alias_index: 1, name: "y".repeat(600_000) }] },
    coverage: { examined: 1, total: 2, exhausted: true, next_offset: null },
  });
  for (const result of [page, next])
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
  expect(() =>
    project(source, { kind: "native-inventory-aliases", source_index: 1 }),
  ).toThrow(
    expect.objectContaining({
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({
          path: ["view", "source_index"],
          reason: "out_of_range",
        }),
      ],
    }),
  );
  expect(() =>
    project(
      { ...source, operation: "list_procedures" },
      { kind: "native-inventory-aliases", source_index: 0 },
    ),
  ).toThrow(
    expect.objectContaining({
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({
          path: ["view", "kind"],
          reason: "invalid_value",
        }),
      ],
    }),
  );
});

it("admits a larger alias selection when it fits the response budget", () => {
  const aliases = Array.from({ length: 200 }, (_, index) => `alias_${index}`);
  const source = parent(
    freezeJsonSnapshot([{ ...rows()[0], matched_aliases: aliases }]),
  );
  const page = project(source, {
    kind: "native-inventory-aliases",
    source_index: 0,
    limit: 200,
  });
  expect(page).toMatchObject({
    items: {
      aliases: aliases.map((name, alias_index) => ({ alias_index, name })),
    },
    coverage: { total: 200, exhausted: true },
  });
});

it.each([{ aliases: ["only"] }, { aliases: ["duplicate", "duplicate"] }])(
  "preserves an explicitly recorded alias list: $aliases",
  ({ aliases }) => {
    const source = parent(
      freezeJsonSnapshot([{ ...rows()[0], matched_aliases: aliases }]),
    );
    const page = project(source, {
      kind: "native-inventory-aliases",
      source_index: 0,
    });
    expect(page).toMatchObject({
      items: {
        state: "recorded",
        aliases: aliases.map((name, alias_index) => ({ name, alias_index })),
      },
      coverage: { total: aliases.length, exhausted: true, next_offset: null },
    });
  },
);

it("keeps an exactly fitting alias in one page", () => {
  const read = (name: string) =>
    project(
      parent(freezeJsonSnapshot([{ ...rows()[0], matched_aliases: [name] }])),
      { kind: "native-inventory-aliases", source_index: 0 },
    );
  const unit = Buffer.byteLength(JSON.stringify(read("x")));
  const result = read("x".repeat(ANALYSIS_VIEW_PAGE_BYTES - unit + 1));
  expect(Buffer.byteLength(JSON.stringify(result))).toBe(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(result.coverage).toMatchObject({
    examined: 1,
    exhausted: true,
    next_offset: null,
  });
});

it("does not refuse an exactly fitting first alias when another name follows", () => {
  const read = (name: string, limit: number) =>
    project(
      parent(
        freezeJsonSnapshot([{ ...rows()[0], matched_aliases: [name, "next"] }]),
      ),
      { kind: "native-inventory-aliases", source_index: 0, limit },
    );
  const unit = Buffer.byteLength(JSON.stringify(read("x", 1)));
  const name = "x".repeat(ANALYSIS_VIEW_PAGE_BYTES - unit + 1);
  const result = read(name, 2);
  expect(Buffer.byteLength(JSON.stringify(result))).toBe(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(result.coverage).toMatchObject({
    examined: 1,
    exhausted: false,
    next_offset: 1,
  });
  expect(result).toMatchObject({
    items: { aliases: [{ alias_index: 0, name }] },
  });
});

it("keeps parent Evidence available when one alias exceeds the page allowance", () => {
  const source = parent(
    freezeJsonSnapshot([
      { ...rows()[0], matched_aliases: ["x".repeat(1_100_000)] },
    ]),
  );
  const result = projectAnalysisView(
    source,
    analysisViewRequestSchema.parse({
      kind: "native-inventory-aliases",
      source_index: 0,
      limit: 1,
    }),
  );
  if (result.ok) throw new Error("Expected a single-alias refusal");
  const refusal = projectAnalysisError(result.error);
  expect(refusal).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      reported_limits: {
        parent_evidence_id: source.evidenceId,
        limit_bytes: 1024 * 1024,
      },
    },
  });
  expect(refusal.remediation.action).toContain(
    "completed parent Evidence record remains available",
  );
  expect(source.normalizedResult).toMatchObject([
    { matched_aliases: ["x".repeat(1_100_000)] },
  ]);
});

it("returns an empty exhausted page without accepting malformed empty alias metadata", () => {
  const source = parent(
    freezeJsonSnapshot([{ ...rows()[0], matched_aliases: ["only"] }]),
  );
  expect(
    project(source, {
      kind: "native-inventory-aliases",
      source_index: 0,
      offset: 1,
    }),
  ).toMatchObject({
    items: { state: "recorded", aliases: [] },
    coverage: { total: 1, exhausted: true, next_offset: null },
  });
  const malformed = parent(
    freezeJsonSnapshot([{ ...rows()[0], matched_aliases: [] }]),
  );
  const refused = projectAnalysisView(
    malformed,
    analysisViewRequestSchema.parse({
      kind: "native-inventory-aliases",
      source_index: 0,
    }),
  );
  if (refused.ok)
    throw new Error("Expected malformed parent metadata to be rejected");
  expect(projectAnalysisError(refused.error).code).toBe("invalid_request");
});

it("continues large procedure inventories with stable source indices", () => {
  const input = Array.from({ length: 6500 }, (_, index) => ({
    address: `0x${(0x1000 + index * 4).toString(16)}`,
    value: `app::${"namespace::".repeat(14)}method_${index}`,
  }));
  const source = parent(freezeJsonSnapshot(input));
  const read = (offset: number) => {
    const view = project(source, {
      kind: "native-inventory",
      offset,
      limit: input.length,
      fields: ["value"],
    });
    if (view.kind !== "native-inventory")
      throw new Error("Expected inventory page");
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return view;
  };
  const first = read(0);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.rows.length);
  if (next === null) throw new Error("Expected a continuation offset");
  const last = read(next);
  expect([...first.rows, ...last.rows]).toEqual(
    input.map((record, source_index) => ({ record, source_index })),
  );
  expect(last.coverage).toMatchObject({
    total: input.length,
    next_offset: null,
  });
});

it("continues through a retained row larger than the page allowance", () => {
  const original = rows();
  original[1]!.value = "x".repeat(ANALYSIS_VIEW_PAGE_BYTES);
  const source = parent(freezeJsonSnapshot(original));
  const read = (offset: number) =>
    project(source, {
      kind: "native-inventory",
      offset,
      limit: 3,
      fields: ["value"],
    });
  for (const [index, next_offset] of [1, 2, null].entries()) {
    expect(read(index)).toMatchObject({
      rows: [
        {
          source_index: index,
          record: {
            address: original[index]!.address,
            value: original[index]!.value,
          },
        },
      ],
      coverage: { total: 3, next_offset },
    });
  }
});
