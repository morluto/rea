import { expect, it } from "vitest";
import type { ErlangBeam } from "../erlang/beam.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

type BeamImport = NonNullable<ErlangBeam["imports"]>[number];
const sha256 = "a".repeat(64);
const artifact = { path: "/fixtures/example.beam", sha256, bytes: 14400 };

const read = (
  imports: ErlangBeam["imports"],
  offset: number,
  selection: {
    modules?: string[];
    indices?: number[];
    fields?: Array<keyof BeamImport>;
  } = {},
) => {
  const report: ErlangBeam = {
    artifact,
    form: {
      location: { offset: 0, bytes: artifact.bytes },
      size: artifact.bytes,
    },
    chunks: [],
    atoms: null,
    atom_encoding: "utf8",
    exports: null,
    imports,
    lambdas: null,
    code: null,
    module: "example",
    coverage: { status: "complete", examined_chunks: 0, atoms: 0 },
    limitations: [],
  };
  const result = projectAnalysisView(
    {
      evidenceId: `ev_${sha256}`,
      operation: "inspect_erlang_beam",
      predicateType: "fixture",
      normalizedResult: report,
      artifact,
      limitations: [],
    },
    {
      kind: "beam",
      collection: "imports",
      offset,
      limit: Math.max(1, imports?.length ?? 64),
      ...selection,
    },
  );
  if (!result.ok) throw result.error;
  const view = result.value;
  if (view.kind !== "beam" || view.page.collection !== "imports")
    throw new Error("Expected a BEAM import page");
  return view;
};

it("continues byte-limited BEAM import pages with original row indices", () => {
  const functionName = "𝒇".repeat(250);
  const selectedModule = "𝒎".repeat(250);
  const imports = Array.from({ length: 800 }, (_, index) => ({
    module_index: index % 8 === 0 ? 1 : 2,
    module: index % 8 === 0 ? "excluded" : selectedModule,
    function_index: 3,
    function: functionName,
    arity: index % 256,
  }));
  const first = read(imports, 0, { modules: [selectedModule] });
  const next = first.coverage.next_offset;
  expect(next).toBe(first.page.items.length);
  if (next === null) throw new Error("Expected a continuation offset");
  const last = read(imports, next, { modules: [selectedModule] });
  for (const view of [first, last])
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
  const expected = imports.flatMap((row, source_index) =>
    row.module === selectedModule ? [{ ...row, source_index }] : [],
  );
  expect(first.coverage.total).toBe(expected.length);
  expect(last.coverage).toMatchObject({
    total: expected.length,
    next_offset: null,
  });
  expect([...first.page.items, ...last.page.items]).toEqual(expected);
});

it("continues before and after an oversized selected BEAM row", () => {
  const row = (name: string, module = "selected"): BeamImport => ({
    module_index: 1,
    module,
    function_index: 2,
    function: name,
    arity: 0,
  });
  const before = row("before");
  const large = row("!".repeat(ANALYSIS_VIEW_PAGE_BYTES + 1));
  const after = row("after");
  const imports = [
    row("excluded", "other"),
    before,
    row("unselected"),
    large,
    after,
  ];
  const selection = { modules: ["selected"], indices: [4, 1, 3, 0] };
  const first = read(imports, 0, selection);
  expect(first.page.items).toEqual([{ ...before, source_index: 1 }]);
  expect(first.coverage).toMatchObject({ total: 3, next_offset: 1 });
  const middle = read(imports, 1, selection);
  expect(middle.page.items).toEqual([{ ...large, source_index: 3 }]);
  expect(middle.coverage).toMatchObject({ total: 3, next_offset: 2 });
  const last = read(imports, 2, selection);
  expect(last.page.items).toEqual([{ ...after, source_index: 4 }]);
  expect(last.coverage).toMatchObject({ total: 3, next_offset: null });
  const projected = read(imports, 0, {
    ...selection,
    fields: ["module", "arity"],
  });
  expect(projected.page.items).toEqual(
    [1, 3, 4].map((source_index) => ({
      module: "selected",
      arity: 0,
      source_index,
    })),
  );
  expect(projected.coverage).toMatchObject({ total: 3, next_offset: null });
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
});

it("keeps unavailable and decoded-empty BEAM tables distinct", () => {
  const missing = read(null, 0);
  const empty = read([], 0);
  expect(missing.page.items).toEqual([]);
  expect(empty.page.items).toEqual([]);
  expect(missing.beam.counts.imports).toBeNull();
  expect(empty.beam.counts.imports).toBe(0);
  expect(missing.coverage.total).toBeNull();
  expect(empty.coverage.total).toBe(0);
});
