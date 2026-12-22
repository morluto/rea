import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { AnalysisInputError } from "../../../src/domain/analysisErrorCore.js";
import { err } from "../../../src/domain/result.js";
import { GhidraSessionError } from "../../../src/ghidra/GhidraSessionError.js";
import { projectSessionError } from "../../../src/ghidra/GhidraSessionErrorProjection.js";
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
      arguments: { start: "0x401000", goal: "nosuch_goal", detail: "complete" },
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

  it("rebinds Ghidra LC_MAIN procedure hints and observed fields to the caller field for follow-up retries", async () => {
    const config = parseConfig({});
    if (!config.ok) throw config.error;
    const client = await connect({
      execute: async (operation, parameters) => {
        if (operation === "procedure_address") {
          if (parameters.procedure === "0x100000460")
            return observed("0x100000460");
          if (parameters.procedure === "0x401000") return observed("0x401000");
          const selector = String(parameters.procedure);
          return err(
            projectSessionError(
              "procedure_address",
              GhidraSessionError.create(
                "remote",
                `Unknown Ghidra procedure name or address: ${selector}`,
                { remote_code: "procedure_not_found" },
                { remoteCode: "procedure_not_found" },
              ),
              {
                limits: config.value,
                programName: "thin-macho",
                source: "fresh-import",
              },
              undefined,
              { procedure: selector },
              { address: "0x100000460", fileOffset: "0x460" },
            ),
          );
        }
        return observed([]);
      },
    });

    const graphMiss = await client.callTool({
      name: "get_call_graph",
      arguments: { address: "main" },
    });
    expect(graphMiss.isError).toBe(true);
    const graphResult = jsonResult(graphMiss);
    expect(graphResult).toMatchObject({
      error: {
        code: "invalid_request",
        remediation: {
          action: expect.stringContaining(
            'by setting address to "0x100000460"',
          ),
        },
        details: {
          operation: "get_call_graph",
          related_parameters: ["address"],
          issues: [
            {
              path: ["address"],
              reason: "invalid_value",
              observed: { address: "main" },
            },
          ],
        },
      },
    });
    expect(JSON.stringify(graphResult)).not.toContain("by setting procedure");
    const graphRetry = await client.callTool({
      name: "get_call_graph",
      arguments: { address: "0x100000460" },
    });
    expect(graphRetry.isError).not.toBe(true);

    const pathMiss = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x401000", goal: "main", detail: "complete" },
    });
    expect(pathMiss.isError).toBe(true);
    const pathResult = jsonResult(pathMiss);
    expect(pathResult).toMatchObject({
      error: {
        code: "invalid_request",
        remediation: {
          action: expect.stringContaining('by setting goal to "0x100000460"'),
        },
        details: {
          operation: "trace_call_path",
          related_parameters: ["goal"],
          issues: [
            {
              path: ["goal"],
              reason: "invalid_value",
              observed: { goal: "main" },
            },
          ],
        },
      },
    });
    expect(JSON.stringify(pathResult)).not.toContain("by setting procedure");
    const pathRetry = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x401000", goal: "0x100000460", detail: "complete" },
    });
    expect(pathRetry.isError).not.toBe(true);
  });
});
