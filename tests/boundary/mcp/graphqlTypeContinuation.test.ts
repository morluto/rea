import { expect, it } from "vitest";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import {
  GRAPHQL_CONTRACT_PROFILE,
  type GraphqlContract,
} from "../../../src/domain/apiContract/graphqlContract.js";

it("delivers a complete oversized GraphQL type and its successor through MCP", async () => {
  const sha256 = "a".repeat(64);
  const names = ["LongType".padEnd(ANALYSIS_VIEW_PAGE_BYTES, "A"), "Query"];
  const types: GraphqlContract["types"] = names.map((name, index) => ({
    type_id: `graphql_type_${String(index).repeat(64)}`,
    name,
    kind: "object",
    extension: false,
    interfaces: [],
    members: [],
    source: {
      role: "schema",
      sha256,
      start_utf16: 0,
      end_utf16: name.length,
      line: index + 1,
      column: 1,
    },
  }));
  const report: GraphqlContract = {
    kind: "graphql-contract",
    format: "graphql-sdl",
    contract_id: `graphql_contract_${sha256}`,
    decoder_profile: GRAPHQL_CONTRACT_PROFILE,
    interpreter: { id: "graphql-js", version: "16" },
    artifact: {
      path: "/schema.graphql",
      sha256,
      bytes: names[0]!.length + 100,
    },
    operations_artifact: null,
    offset_units: "utf16-code-units",
    model_roots: { query: "Query", mutation: null, subscription: null },
    types,
    fields: [],
    definitions: [],
    references: [],
    fragment_spreads: [],
    diagnostics: [],
    summary: {
      types: types.length,
      fields: 0,
      definitions: 0,
      references: 0,
      unknown_references: 0,
      model_only_references: 0,
      fragment_spreads: 0,
      unresolved_spreads: 0,
      diagnostics: 0,
    },
    source_coverage: {
      status: "complete-within-scope",
      schema_declarations: "complete",
      schema_model: "constructed",
      operations: "not-supplied",
      operation_validation: "field-resolution-only",
      endpoint_behavior: "unknown",
    },
    limitations: [],
  };

  const { session, client } = await connectRetainedFacts();
  const parent = createEvidence(
    { ...report.artifact, format: "file" },
    { id: "rea-workflow", name: "REA workflow", version: "1" },
    {
      operation: "inspect_api_contract",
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
          kind: "graphql-contract",
          collection: "types",
          offset,
          limit: 3,
        },
      }),
    );
    const page = analysisViewResultSchema.parse(evidence.normalized_result);
    expect(page).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      coverage: { total: 2, next_offset: offset === 0 ? 1 : null },
      items: [{ name: names[offset], type_id: types[offset]!.type_id }],
    });
  };
  await read(0);
  await read(1);
});
