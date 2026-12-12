import { afterEach, describe, expect, it } from "vitest";
import { AnalysisInputError } from "../../../src/domain/analysisErrorCore.js";
import { err } from "../../../src/domain/result.js";
import { observed } from "../../fixtures/analysisExecution.js";
import {
  closeEnhancedToolResources,
  connect,
  jsonResult,
} from "./enhancedToolsHarness.js";

afterEach(closeEnhancedToolResources);

describe("call graph and call path selector errors over MCP", () => {
  it("attributes delegated procedure_address input refusals to get_call_graph and trace_call_path", async () => {
    const client = await connect({
      execute: async (operation, parameters) => {
        if (operation === "procedure_address") {
          if (parameters.procedure === "0x401000") return observed("0x401000");
          return err(
            new AnalysisInputError(
              "procedure_address",
              {
                conformsToInputContract: false,
                userMessage: 'Unknown procedure "nosuch".',
              },
              [
                {
                  path: ["procedure"],
                  reason: "invalid_value",
                  observed:
                    typeof parameters.procedure === "string"
                      ? parameters.procedure
                      : null,
                },
              ],
            ),
          );
        }
        return observed([]);
      },
    });

    const graphError = await client.callTool({
      name: "get_call_graph",
      arguments: { address: "nosuch" },
    });
    expect(graphError.isError).toBe(true);
    expect(jsonResult(graphError)).toEqual({
      error: {
        code: "invalid_request",
        category: "invalid_input",
        message: 'Unknown procedure "nosuch".',
        retryable: false,
        retry_class: "change_first",
        remediation: {
          action:
            "Read the declared input schema or CLI usage for get_call_graph; if using MCP and the catalog may be stale, call tools/list. Correct the listed fields, then retry. Do not repeat the unchanged call.",
        },
        recovery: {
          kind: "inspect_input_contract",
          operation: "get_call_graph",
        },
        details: {
          operation: "get_call_graph",
          issues: [
            {
              path: ["address"],
              reason: "invalid_value",
              observed: "nosuch",
            },
          ],
        },
      },
    });

    const pathGoalError = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x401000", goal: "nosuch_goal" },
    });
    expect(pathGoalError.isError).toBe(true);
    expect(jsonResult(pathGoalError)).toEqual({
      error: {
        code: "invalid_request",
        category: "invalid_input",
        message: 'Unknown procedure "nosuch".',
        retryable: false,
        retry_class: "change_first",
        remediation: {
          action:
            "Read the declared input schema or CLI usage for trace_call_path; if using MCP and the catalog may be stale, call tools/list. Correct the listed fields, then retry. Do not repeat the unchanged call.",
        },
        recovery: {
          kind: "inspect_input_contract",
          operation: "trace_call_path",
        },
        details: {
          operation: "trace_call_path",
          issues: [
            {
              path: ["goal"],
              reason: "invalid_value",
              observed: "nosuch_goal",
            },
          ],
        },
      },
    });
  });
});
