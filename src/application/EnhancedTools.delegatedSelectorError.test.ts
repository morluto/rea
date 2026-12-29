import { describe, expect, it } from "vitest";
import { EnhancedTools } from "./EnhancedTools.js";
import {
  AnalysisInputError,
  AnalysisOutputError,
} from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
import { err } from "../domain/result.js";
import { observed } from "../../tests/fixtures/analysisExecution.js";

const portReturning = (
  onProcedure: (procedure: unknown) => AnalysisInputError | AnalysisOutputError,
): AnalysisOperationPort => ({
  execute: async (operation, parameters) => {
    if (operation === "procedure_address") {
      if (parameters.procedure === "0x401000") return observed("0x401000");
      return err(onProcedure(parameters.procedure));
    }
    return observed([]);
  },
});

describe("delegated procedure_address input error attribution", () => {
  it("remaps ambiguousSelector, related.parameters, and diagnostics to get_call_graph.address", async () => {
    const tools = new EnhancedTools(
      portReturning(
        () =>
          new AnalysisInputError(
            "procedure_address",
            {
              diagnostics: { match_count: 2 },
              related: {
                parameters: ["procedure"],
                operations: ["list_names"],
              },
              ambiguousSelector: {
                field: ["procedure"],
                candidates: ["0x401000", "0x402000"],
              },
            },
            [{ path: ["procedure"], reason: "invalid_value" }],
          ),
      ),
    );

    const result = await tools.executeValidated({
      name: "get_call_graph",
      input: { address: "_strcmp", direction: "forward" },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    const projected = projectAnalysisError(result.error);
    expect(projected.code).toBe("invalid_request");
    expect(projected.details).toEqual({
      operation: "get_call_graph",
      issues: [{ path: ["address"], reason: "invalid_value" }],
      diagnostics: { match_count: 2 },
      related_parameters: ["address"],
      related_operations: ["list_names"],
      refusal: {
        kind: "ambiguous_selector",
        operation: "get_call_graph",
        field: ["address"],
        candidates: ["0x401000", "0x402000"],
      },
    });
    expect(projected.remediation?.action).toContain("address");
    expect(projected.remediation?.action).not.toContain("procedure");
  });

  it("maps trace_call_path start and goal refusals independently while preserving conforming recoveries", async () => {
    const tools = new EnhancedTools(
      portReturning((procedure) =>
        procedure === "custom_remediation"
          ? new AnalysisInputError(
              "procedure_address",
              {
                conformsToInputContract: true,
                userMessage: "Procedure selector is not present in binary.",
                remediationAction:
                  "Choose an address from search_procedures, then retry trace_call_path.",
              },
              [{ path: ["procedure"], reason: "invalid_value" }],
            )
          : new AnalysisInputError(
              "procedure_address",
              {
                conformsToInputContract: true,
                userMessage: `No analyzed procedure is named ${JSON.stringify(procedure)}.`,
                selectorRecovery: [
                  {
                    kind: "operations",
                    names: ["search_procedures", "list_names"],
                    prefix: "Find an observed name or address with ",
                    suffix: ", then retry.",
                  },
                ],
                continuingCallerGuidance: {
                  selectorRecovery: [
                    { kind: "text", text: "Retry by setting " },
                    { kind: "parameter", name: "procedure" },
                    { kind: "text", text: ' to "0x401000".' },
                  ],
                },
              },
              [
                {
                  path: ["procedure"],
                  reason: "invalid_value",
                  ...(typeof procedure === "string"
                    ? { observed: { procedure } }
                    : {}),
                },
              ],
            ),
      ),
    );

    const startFailed = await tools.executeValidated({
      name: "trace_call_path",
      input: { start: "missing_start", goal: "0x401000", direction: "forward" },
    });
    const goalFailed = await tools.executeValidated({
      name: "trace_call_path",
      input: { start: "0x401000", goal: "missing_goal", direction: "forward" },
    });
    const customFailed = await tools.executeValidated({
      name: "trace_call_path",
      input: {
        start: "0x401000",
        goal: "custom_remediation",
        direction: "forward",
      },
    });

    expect(startFailed.ok).toBe(false);
    expect(goalFailed.ok).toBe(false);
    expect(customFailed.ok).toBe(false);
    if (startFailed.ok || goalFailed.ok || customFailed.ok) return;
    expect(projectAnalysisError(startFailed.error).details).toEqual({
      operation: "trace_call_path",
      issues: [
        {
          path: ["start"],
          reason: "invalid_value",
          observed: { start: "missing_start" },
        },
      ],
    });
    expect(projectAnalysisError(goalFailed.error)).toEqual({
      code: "invalid_request",
      category: "invalid_input",
      message: 'No analyzed procedure is named "missing_goal".',
      retryable: false,
      retry_class: "change_first",
      remediation: {
        action: 'Retry by setting goal to "0x401000".',
      },
      details: {
        operation: "trace_call_path",
        issues: [
          {
            path: ["goal"],
            reason: "invalid_value",
            observed: { goal: "missing_goal" },
          },
        ],
      },
    });
    expect(
      projectAnalysisError(goalFailed.error, "invocation").remediation.action,
    ).toBe(
      "Find an observed name or address with search_procedures or list_names, then retry.",
    );
    expect(projectAnalysisError(customFailed.error)).toEqual({
      code: "invalid_request",
      category: "invalid_input",
      message: "Procedure selector is not present in binary.",
      retryable: false,
      retry_class: "change_first",
      remediation: {
        action:
          "Choose an address from search_procedures, then retry trace_call_path.",
      },
      details: {
        operation: "trace_call_path",
        issues: [{ path: ["goal"], reason: "invalid_value" }],
      },
    });
  });

  it("identifies the refused trace_call_path goals entry", async () => {
    const tools = new EnhancedTools(
      portReturning(
        (procedure) =>
          new AnalysisInputError(
            "procedure_address",
            {
              related: { parameters: ["procedure"] },
              ambiguousSelector: {
                field: ["procedure"],
                candidates: ["0x402000", "0x403000"],
              },
            },
            [
              {
                path: ["procedure"],
                reason: "invalid_value",
                observed: { procedure: String(procedure) },
              },
            ],
          ),
      ),
    );

    const result = await tools.executeValidated({
      name: "trace_call_path",
      input: {
        start: "0x401000",
        goals: ["0x401000", "duplicate"],
        direction: "backward",
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    const projected = projectAnalysisError(result.error);
    expect(projected.details).toMatchObject({
      operation: "trace_call_path",
      issues: [
        {
          path: ["goals", 1],
          reason: "invalid_value",
          observed: { goals: "duplicate" },
        },
      ],
      related_parameters: ["goals"],
      refusal: {
        kind: "ambiguous_selector",
        operation: "trace_call_path",
        field: ["goals", 1],
        candidates: ["0x402000", "0x403000"],
      },
    });
    expect(projected.remediation?.action).toContain("goals.1");
  });

  it("keeps non-input errors and unrelated operations unchanged", async () => {
    const outputErrTools = new EnhancedTools(
      portReturning(
        () =>
          new AnalysisOutputError(
            "procedure_address",
            "provider returned no canonical procedure address",
          ),
      ),
    );
    const otherInputTools = new EnhancedTools(
      portReturning(
        () =>
          new AnalysisInputError("search_procedures", undefined, [
            { path: ["procedure"], reason: "invalid_value" },
          ]),
      ),
    );

    const outputRes = await outputErrTools.executeValidated({
      name: "get_call_graph",
      input: { address: "malformed_procedure", direction: "forward" },
    });
    const otherRes = await otherInputTools.executeValidated({
      name: "get_call_graph",
      input: { address: "other_operation", direction: "forward" },
    });

    expect(outputRes.ok).toBe(false);
    expect(otherRes.ok).toBe(false);
    if (outputRes.ok || otherRes.ok) return;
    expect(outputRes.error).toBeInstanceOf(AnalysisOutputError);
    expect(outputRes.error).toMatchObject({
      _tag: "AnalysisOutputError",
      operation: "procedure_address",
    });
    expect(otherRes.error).toBeInstanceOf(AnalysisInputError);
    expect(otherRes.error).toMatchObject({
      _tag: "AnalysisInputError",
      operation: "search_procedures",
    });
  });
});
