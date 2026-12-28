import { expect, it } from "vitest";
import type { ErlangBeam } from "../erlang/beam.js";
import { projectAnalysisView } from "./analysisView.js";

const sha256 = "a".repeat(64);
const artifact = { path: "/fixtures/example.beam", sha256, bytes: 14400 };

const read = (imports: ErlangBeam["imports"]) => {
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
      offset: 0,
      limit: 64,
    },
  );
  if (!result.ok) throw result.error;
  const view = result.value;
  if (view.kind !== "beam" || view.page.collection !== "imports")
    throw new Error("Expected a BEAM import page");
  return view;
};

it("keeps unavailable and decoded-empty BEAM tables distinct", () => {
  const missing = read(null);
  const empty = read([]);
  expect(missing.page.items).toEqual([]);
  expect(empty.page.items).toEqual([]);
  expect(missing.beam.counts.imports).toBeNull();
  expect(empty.beam.counts.imports).toBe(0);
  expect(missing.coverage.total).toBeNull();
  expect(empty.coverage.total).toBe(0);
});
