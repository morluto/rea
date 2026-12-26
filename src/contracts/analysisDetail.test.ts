import { expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";

import type { Evidence } from "../domain/evidence.js";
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
import { AGENT_BUDGET_OPERATIONS } from "../domain/analysisView/retainedViewOperations.js";
import { TOOL_CONTRACTS, toolContract } from "./toolContracts.js";
import {
  advertisedInputJsonSchema,
  advertisedOutputJsonSchema,
} from "./toolSchemaMetadata.js";

const receiptFor = (
  parent: Evidence,
  kind:
    | "summary"
    | "api-surface"
    | "environment-manifest"
    | "environment-state",
) => {
  const projected = projectAnalysisView(
    {
      predicateType: parent.predicate_type,
      evidenceId: parent.evidence_id,
      operation: parent.operation,
      normalizedResult: parent.normalized_result,
      parameters: parent.parameters,
      subject: parent.subject,
      limitations: parent.limitations,
    },
    analysisViewRequestSchema.parse({ kind }),
  );
  if (!projected.ok) throw projected.error;
  return { ...parent, normalized_result: projected.value };
};

it("advertises only that operation's summary from analysis detail outputs", () => {
  const layout = receiptFor(analysisViewLayoutEvidence(), "summary");
  const javascript = receiptFor(analysisViewJavaScriptEvidence(), "summary");
  expect(
    binaryLayoutSummaryViewResultSchema.safeParse(layout.normalized_result)
      .success,
  ).toBe(true);
  expect(
    javascriptApplicationSummaryViewResultSchema.safeParse(
      javascript.normalized_result,
    ).success,
  ).toBe(true);
  expect(
    binaryLayoutSummaryViewResultSchema.safeParse(javascript.normalized_result)
      .success,
  ).toBe(false);

  const ajv = new Ajv2020({
    strict: false,
    validateFormats: false,
    inlineRefs: false,
    code: { optimize: false },
  });
  const validator = (name: Parameters<typeof toolContract>[0]) =>
    ajv.compile(advertisedOutputJsonSchema(toolContract(name)));
  const acceptsLayout = validator("inspect_binary_layout");
  const acceptsJavaScript = validator("analyze_javascript_application");
  const acceptsView = validator("inspect_analysis_view");
  expect(acceptsLayout(layout)).toBe(true);
  expect(acceptsJavaScript(javascript)).toBe(true);

  const parent = analysisViewCaptureEvidence(environmentStateCaptureFixture());
  for (const kind of [
    "summary",
    "api-surface",
    "environment-manifest",
    "environment-state",
  ] as const) {
    const receipt = receiptFor(parent, kind);
    expect(acceptsView(receipt), kind).toBe(true);
    const { normalized_result } = receipt;
    expect(acceptsLayout({ ...layout, normalized_result }), kind).toBe(false);
    expect(acceptsJavaScript({ ...javascript, normalized_result }), kind).toBe(
      false,
    );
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

it("registers the agent result budget for every contract whose omitted detail is budgeted", () => {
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

it.each([...AGENT_BUDGET_OPERATIONS])(
  "tells callers of %s which tool reads its retained result",
  (name) => {
    const contract = toolContract(name);
    const reader =
      name === "frida_session_status"
        ? "export_evidence_bundle"
        : "inspect_analysis_view";
    expect(
      contract.description +
        JSON.stringify(advertisedInputJsonSchema(contract).properties),
    ).toContain(reader);
  },
);
