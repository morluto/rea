import { expect, it } from "vitest";
import { projectAnalysisView } from "./analysisView.js";

it("keeps older OpenAPI Evidence readable without treating unrecorded requestBody references as zero", () => {
  const digest = "a".repeat(64);
  const report = {
    contract_id: `api_contract_${digest}`,
    format: "openapi-json",
    openapi: "3.1.0",
    artifact: { path: "/spec.json", sha256: digest, bytes: 123 },
    info: { title: "Legacy", version: "1" },
    operations: [],
    path_item_references: [],
    diagnostics: [],
    summary: {
      operation_slots: 0,
      declared: 0,
      unknown: 0,
      unresolved_path_items: 0,
      diagnostics: 0,
    },
    source_coverage: {
      scope: "path-operations",
      status: "complete-within-scope",
      paths_state: "object",
      path_entries_examined: 0,
      reference_resolution: "same-document-path-items",
      schema_validation: "not-performed",
      duplicate_json_members: "last-value-wins",
    },
    limitations: [],
  };
  const parent = {
    operation: "inspect_api_contract",
    predicateType: "rea.analysis",
    evidenceId: `ev_${digest}`,
    normalizedResult: report,
    limitations: [],
  };
  expect(projectAnalysisView(parent, { kind: "summary" })).toMatchObject({
    ok: true,
    value: {
      summary: {
        summary: report.summary,
        source_coverage: report.source_coverage,
      },
    },
  });
  const page = { kind: "api-contract", offset: 0, limit: 10 } as const;
  expect(
    projectAnalysisView(parent, { ...page, collection: "operations" }),
  ).toMatchObject({
    ok: true,
    value: { items: [], coverage: { total: 0 } },
  });
  expect(
    projectAnalysisView(parent, {
      ...page,
      collection: "request-body-references",
    }),
  ).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      conformsToInputContract: true,
      userMessage: expect.stringContaining("did not record"),
      remediationAction: expect.stringContaining("inspect_api_contract"),
      issues: [{ path: ["view", "collection"] }],
    },
  });
});
