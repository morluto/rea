import { expect, it } from "vitest";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import type { ErlangBeam } from "../../../src/domain/erlang/beam.js";
it("retains BEAM import identity after filtering a module and paging a large name", async () => {
  type BeamImport = NonNullable<ErlangBeam["imports"]>[number];
  const sha256 = "a".repeat(64);
  const artifact = { path: "/fixtures/example.beam", sha256, bytes: 14400 };

  const row = (name: string, module = "selected"): BeamImport => ({
    module_index: 1,
    module,
    function_index: 2,
    function: name,
    arity: 0,
  });
  const imports = [
    row("skip", "other"),
    row("名".repeat(Math.ceil(ANALYSIS_VIEW_PAGE_BYTES / 3))),
    row("last"),
  ];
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

  const { session, client } = await connectRetainedFacts();
  const parent = createEvidence(
    { ...artifact, format: "file" },
    { id: "rea-workflow", name: "REA workflow", version: "1" },
    {
      operation: "inspect_erlang_beam",
      parameters: {},
      result: report,
      confidence: "derived",
      limitations: [],
    },
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  const read = async (offset: number) => {
    const evidence = parseEvidence(
      await callStructured(client, "inspect_analysis_view", {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: {
          kind: "beam",
          collection: "imports",
          modules: ["selected"],
          offset,
          limit: 3,
        },
      }),
    );
    const page = analysisViewResultSchema.parse(evidence.normalized_result);
    expect(page).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      coverage: { total: 2, next_offset: offset === 0 ? 1 : null },
      page: { items: [{ ...imports[offset + 1], source_index: offset + 1 }] },
    });
  };
  await read(0);
  await read(1);
});
