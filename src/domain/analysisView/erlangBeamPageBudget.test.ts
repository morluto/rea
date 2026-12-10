import { expect, it } from "vitest";
import type { ErlangBeam } from "../erlang/beam.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it("continues byte-limited BEAM import pages with original row indices", () => {
  const sha256 = "a".repeat(64);
  const artifact = { path: "/fixtures/example.beam", sha256, bytes: 14400 };
  const functionName = "𝒇".repeat(250);
  const selectedModule = "𝒎".repeat(250);
  const imports = Array.from({ length: 800 }, (_, index) => ({
    module_index: index % 8 === 0 ? 1 : 2,
    module: index % 8 === 0 ? "excluded" : selectedModule,
    function_index: 3,
    function: functionName,
    arity: index % 256,
  }));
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
  const read = (offset: number) => {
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
        modules: [selectedModule],
        offset,
        limit: imports.length,
      },
    );
    if (!result.ok) throw result.error;
    const view = result.value;
    if (view.kind !== "beam" || view.page.collection !== "imports")
      throw new Error("Expected a BEAM import page");
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return view;
  };
  const first = read(0);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.page.items.length);
  if (next === null) throw new Error("Expected a continuation offset");
  const last = read(next);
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
