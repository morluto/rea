import { expect, it } from "vitest";
import {
  GRAPHQL_CONTRACT_PROFILE,
  type GraphqlContract,
} from "../apiContract/graphqlContract.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it("returns a large retained GraphQL type and continues with the next type", () => {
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
  const read = (offset: number) =>
    projectAnalysisView(
      {
        evidenceId: `ev_${sha256}`,
        operation: "inspect_api_contract",
        predicateType: "fixture",
        normalizedResult: report,
        artifact: report.artifact,
        limitations: [],
      },
      { kind: "graphql-contract", collection: "types", offset, limit: 2 },
    );

  expect(read(0)).toMatchObject({
    ok: true,
    value: {
      items: [{ type_id: types[0]!.type_id, name: names[0] }],
      coverage: { total: 2, next_offset: 1 },
    },
  });
  expect(read(1)).toMatchObject({
    ok: true,
    value: {
      items: [{ type_id: types[1]!.type_id, name: "Query" }],
      coverage: { total: 2, next_offset: null },
    },
  });
});
