import { expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";

import { projectAnalysisView } from "../domain/analysisView/analysisView.js";
import { binaryLayoutSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/binaryLayoutSummarySchema.js";
import { javascriptApplicationSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/javascriptApplicationSummarySchema.js";
import { analysisViewRequestSchema } from "../domain/analysisView/analysisViewRequest.js";
import {
  analysisViewCaptureEvidence,
  analysisViewJavaScriptEvidence,
  analysisViewLayoutEvidence,
  environmentStateCaptureFixture,
} from "../../tests/fixtures/analysisView.js";
import { toolContract } from "./toolContracts.js";
import {
  advertisedInputJsonSchema,
  advertisedOutputJsonSchema,
} from "./toolSchemaMetadata.js";

const projectSummary = (parent: {
  readonly evidence_id: string;
  readonly predicate_type: string;
  readonly operation: string;
  readonly normalized_result: unknown;
  readonly limitations: readonly string[];
}) =>
  projectAnalysisView(
    {
      predicateType: parent.predicate_type,
      evidenceId: parent.evidence_id,
      operation: parent.operation,
      normalizedResult: parent.normalized_result,
      limitations: parent.limitations,
    },
    { kind: "summary" },
  );

it("advertises only that operation's summary from analysis detail outputs", () => {
  const layout = projectSummary(analysisViewLayoutEvidence());
  const javascript = projectSummary(analysisViewJavaScriptEvidence());
  if (!layout.ok || !javascript.ok) throw new Error("Expected summaries");
  expect(
    binaryLayoutSummaryViewResultSchema.safeParse(layout.value).success,
  ).toBe(true);
  expect(
    javascriptApplicationSummaryViewResultSchema.safeParse(javascript.value)
      .success,
  ).toBe(true);
  expect(
    binaryLayoutSummaryViewResultSchema.safeParse(javascript.value).success,
  ).toBe(false);

  const ajv = new Ajv2020({
    strict: false,
    validateFormats: false,
    inlineRefs: false,
    code: { optimize: false },
  });
  const validators = Object.fromEntries(
    (
      [
        "inspect_binary_layout",
        "analyze_javascript_application",
        "inspect_analysis_view",
      ] as const
    ).map((name) => [
      name,
      ajv.compile(advertisedOutputJsonSchema(toolContract(name))),
    ]),
  );
  const layoutReceipt = {
    ...analysisViewLayoutEvidence(),
    normalized_result: layout.value,
  };
  const javascriptReceipt = {
    ...analysisViewJavaScriptEvidence(),
    normalized_result: javascript.value,
  };
  expect(validators.inspect_binary_layout!(layoutReceipt)).toBe(true);
  expect(validators.analyze_javascript_application!(javascriptReceipt)).toBe(
    true,
  );
  const parent = analysisViewCaptureEvidence(environmentStateCaptureFixture());
  const captureParent = {
    predicateType: parent.predicate_type,
    evidenceId: parent.evidence_id,
    operation: parent.operation,
    normalizedResult: parent.normalized_result,
    parameters: parent.parameters,
    subject: parent.subject,
    limitations: parent.limitations,
  };
  const captureSummary = projectAnalysisView(captureParent, {
    kind: "summary",
  });
  if (!captureSummary.ok) throw captureSummary.error;
  const captureReceipt = { ...parent, normalized_result: captureSummary.value };
  expect(validators.inspect_analysis_view!(captureReceipt)).toBe(true);
  expect(
    validators.inspect_binary_layout!({
      ...layoutReceipt,
      normalized_result: captureSummary.value,
    }),
  ).toBe(false);
  expect(
    validators.analyze_javascript_application!({
      ...javascriptReceipt,
      normalized_result: captureSummary.value,
    }),
  ).toBe(false);
  for (const kind of [
    "api-surface",
    "environment-manifest",
    "environment-state",
  ] as const) {
    const projected = projectAnalysisView(
      captureParent,
      analysisViewRequestSchema.parse({ kind }),
    );
    if (!projected.ok) throw projected.error;
    const receipt = { ...parent, normalized_result: projected.value };
    expect(validators.inspect_analysis_view!(receipt), kind).toBe(true);
    expect(
      validators.inspect_binary_layout!({
        ...layoutReceipt,
        normalized_result: projected.value,
      }),
      kind,
    ).toBe(false);
    expect(
      validators.analyze_javascript_application!({
        ...javascriptReceipt,
        normalized_result: projected.value,
      }),
      kind,
    ).toBe(false);
  }
});

const hasBudgetedDetail = (schema: unknown): boolean => {
  if (typeof schema !== "object" || schema === null) return false;
  const record = schema as Record<string, unknown>;
  const detail = (record.properties as Record<string, unknown> | undefined)
    ?.detail as Record<string, unknown> | undefined;
  if (
    detail !== undefined &&
    (detail.const === "summary" ||
      (Array.isArray(detail.enum) && detail.enum.includes("summary"))) &&
    detail.default !== "complete" &&
    detail.default !== "summary"
  ) {
    return true;
  }
  return ["anyOf", "oneOf", "allOf"].some((key) => {
    const alternatives = record[key];
    return Array.isArray(alternatives) && alternatives.some(hasBudgetedDetail);
  });
};

it("registers the agent result budget for every contract whose omitted detail is budgeted", async () => {
  const [{ TOOL_CONTRACTS }, { AGENT_BUDGET_OPERATIONS }, { z }] =
    await Promise.all([
      import("./toolContracts.js"),
      import("../domain/analysisView/retainedViewOperations.js"),
      import("zod"),
    ]);
  const budgeted = TOOL_CONTRACTS.flatMap((contract) => {
    if (contract.name === "get_evidence_bundle") return [];
    const usesBudget = hasBudgetedDetail(
      z.toJSONSchema(contract.inputSchema, {
        io: "input",
        unrepresentable: "any",
      }),
    );
    return usesBudget ? [contract.name] : [];
  });
  expect([...AGENT_BUDGET_OPERATIONS].sort()).toEqual(budgeted.sort());
});

it("describes get_call_graph's budgeted delivery and withheld-summary recovery", () => {
  const description = toolContract("get_call_graph").description;
  expect(description).toContain(
    "Omitted detail follows the agent result budget",
  );
  expect(description).toContain(
    "when the retaining session offers inspect_analysis_view",
  );
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).toContain("native-observation");
});

it("describes procedure_references's budgeted delivery and withheld-summary recovery", () => {
  const description = toolContract("procedure_references").description;
  expect(description).toContain(
    "Omitted detail returns complete Evidence inline when it fits the agent result budget",
  );
  expect(description).toContain(
    "MCP session that retains Evidence and offers inspect_analysis_view",
  );
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).toContain(
    "Other sessions return complete Evidence within the transport limit",
  );
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
});

it("describes inspect_with_objdump's budgeted delivery and withheld-summary recovery", () => {
  const description = toolContract("inspect_with_objdump").description;
  expect(description).toContain(
    "Omitted detail returns complete Evidence inline when it fits the agent result budget",
  );
  expect(description).toContain(
    "retaining MCP session that offers inspect_analysis_view returns the retained summary",
  );
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).toContain(
    "The CLI returns delivery facts without a summary when the summary does not fit",
  );
  expect(description).toContain(
    "Other MCP sessions return complete Evidence within the transport limit",
  );
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
  expect(description).toContain(
    "detail summary retains complete Evidence and returns one command observation summary",
  );
});

it("names trace_feature's paging recovery and retained view", () => {
  const description = toolContract("trace_feature").description;
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).toContain("inspect_analysis_view");
  expect(description).toContain("native-feature-trace");
});

it("describes inspect_erlang_beam's omitted-detail delivery and withheld-summary recovery", () => {
  const description = toolContract("inspect_erlang_beam").description;
  expect(description).toContain(
    "Omitted detail follows the agent result budget",
  );
  expect(description).toContain("delivery.next");
  expect(description).toContain("details.reported_limits.agent_budget.next");
});

it("describes inspect_macho's omitted detail as budgeted delivery", () => {
  const schema = advertisedInputJsonSchema(toolContract("inspect_macho"));
  const properties = schema.properties as
    | Record<string, { description?: string }>
    | undefined;
  const description = properties?.detail?.description ?? "";
  expect(description).toContain("within the agent result budget");
  expect(description).toContain(
    "when the session retains Evidence and offers inspect_analysis_view",
  );
  expect(description).not.toContain("Omitted or complete returns");
});

it("describes artifact inspection omitted detail as budgeted delivery", () => {
  expect(toolContract("inspect_artifact").description).toContain(
    "Omitted detail follows the agent result budget",
  );
  for (const name of [
    "inspect_artifact",
    "decode_interface_builder",
  ] as const) {
    const schema = advertisedInputJsonSchema(toolContract(name));
    const properties = schema.properties as
      | Record<string, { description?: string }>
      | undefined;
    const description = properties?.detail?.description ?? "";
    expect(description, name).toContain("within the agent result budget");
    expect(description, name).toContain(
      "when the session retains Evidence and offers inspect_analysis_view",
    );
    expect(description, name).not.toContain("Omitted or complete returns");
  }
});

it("describes inspect_devicetree's omitted detail as budgeted delivery", () => {
  const description = toolContract("inspect_devicetree").description;
  expect(description).toContain("agent result budget");
  expect(description).toContain(
    "detail complete requests full inline delivery",
  );
  expect(description).toContain(
    "when the session retains Evidence and offers inspect_analysis_view",
  );
});

it("describes inspect_labview_artifact's retained summary and withheld-summary recovery", () => {
  const description = toolContract("inspect_labview_artifact").description;
  expect(description).toContain(
    "when the session retains Evidence and offers inspect_analysis_view",
  );
  expect(description).toContain(
    "return a retained summary when it fits and can be retained, or paging instructions",
  );
});

it("describes inspect_dart_aot's retained summary and withheld-summary recovery", () => {
  const description = toolContract("inspect_dart_aot").description;
  expect(description).toContain(
    "when the session retains Evidence and offers inspect_analysis_view",
  );
  expect(description).toContain(
    "return a retained summary when it fits and can be retained, or paging instructions",
  );
});

it("describes observe_web_execution's withheld-summary recovery", () => {
  const description = toolContract("observe_web_execution").description;
  expect(description).toContain("resource_constraint");
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).toContain(
    "when the session retains Evidence and offers inspect_analysis_view",
  );
});
