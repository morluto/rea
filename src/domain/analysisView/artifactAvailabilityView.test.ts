import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import type { ErlangBeam } from "../erlang/beam.js";
import type { ModelArtifact } from "../model/modelArtifact.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const parent = (
  operation: string,
  result: ErlangBeam | ModelArtifact,
): AnalysisViewParent => {
  const evidence = createEvidence(
    { path: result.artifact.path, sha256: "a".repeat(64), format: "file" },
    { id: "fixture", name: "Fixture reader", version: "1" },
    { operation, parameters: {}, result },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation,
    subject: evidence.subject,
    normalizedResult: result,
    limitations: [],
  };
};

const beam: ErlangBeam = {
  artifact: {
    path: "/artifacts/module.beam",
    sha256: "a".repeat(64),
    bytes: 12,
  },
  form: { location: { offset: 0, bytes: 12 }, size: 4 },
  chunks: [],
  atoms: null,
  atom_encoding: null,
  exports: null,
  imports: null,
  lambdas: null,
  code: null,
  module: null,
  coverage: { status: "complete", examined_chunks: 0, atoms: 0 },
  limitations: [],
};

it.each(["atoms", "exports", "locals", "imports", "lambdas"] as const)(
  "distinguishes unavailable BEAM %s from a decoded empty table",
  (collection) => {
    for (const available of [false, true]) {
      const result = projectAnalysisView(
        parent("inspect_erlang_beam", {
          ...beam,
          [collection]: available ? [] : null,
        }),
        { kind: "beam", collection, offset: 7, limit: 1 },
      );
      if (!result.ok) throw result.error;
      expect(result.value.coverage).toEqual({
        status: available ? "empty" : "unavailable",
        examined: 0,
        total: available ? 0 : null,
        next_offset: null,
        exhausted: available,
      });
      expect(result.value).toMatchObject({ page: { collection, items: [] } });
      if (!available)
        expect(result.value.unknowns.join(" ")).toContain(
          `No ${collection} table was decoded`,
        );
    }
  },
);

it("keeps local functions unknown when viewing BEAM Evidence that omits locals", () => {
  const result = projectAnalysisView(parent("inspect_erlang_beam", beam), {
    kind: "beam",
    collection: "locals",
    offset: 0,
    limit: 1,
  });
  if (!result.ok) throw result.error;
  if (result.value.kind !== "beam") throw new Error("Expected a BEAM view");
  expect(result.value.beam.counts).not.toHaveProperty("locals");
  expect(result.value.page).toEqual({ collection: "locals", items: [] });
  expect(result.value.coverage).toMatchObject({
    status: "unavailable",
    total: null,
    exhausted: false,
  });
});

const model: ModelArtifact = {
  artifact: {
    path: "/artifacts/model.gguf",
    file_size: 32,
    header_sha256: "a".repeat(64),
    header_length: 32,
    sha256: "a".repeat(64),
    bytes_read: 32,
    read_scope: "full-file",
  },
  format: "gguf",
  version: 3,
  byte_order: "little",
  alignment: 32,
  tensor_data_offset: 32,
  metadata: [],
  tensors: [],
  totals: {
    confidence: "derived",
    parameter_count: "0",
    tensor_bytes: 0,
    by_type: [],
  },
  coverage: {
    header: "complete",
    tensor_data: "not-interpreted",
    array_values: "partial",
    tensor_ranges: "partial",
    storage_sizes: "partial",
  },
  limitations: [
    "Array metadata retains only the requested preview; storage sizes remain unknown.",
  ],
};

it("retains model producer limitations with no envelope warnings", () => {
  const result = projectAnalysisView(parent("inspect_model_artifact", model), {
    kind: "model-artifact",
    collection: "types",
    offset: 0,
    limit: 1,
  });
  if (!result.ok) throw result.error;
  expect(result.value.limitations).toEqual(model.limitations);
});
