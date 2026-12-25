import type { Client } from "@modelcontextprotocol/client";
import type { McpToolCatalogProfile } from "../config/mcpToolCatalogProfile.js";
import type { McpOutputSchemaProfile } from "../contracts/mcpSchemaPresentation.js";
import { jsonByteLength } from "../domain/jsonSerialization.js";

export interface McpDoctorCatalogProfiles {
  readonly tool_catalog: McpToolCatalogProfile | null;
  readonly input_schema: "compact" | null;
  readonly output_schema: McpOutputSchemaProfile | null;
}

interface ToolSize {
  readonly name: string;
  readonly json_bytes: number;
  readonly input_schema_json_bytes: number;
  readonly output_schema_json_bytes: number;
}

export const measureMcpDoctorCatalog = (
  result: Awaited<ReturnType<Client["listTools"]>>,
  profiles: McpDoctorCatalogProfiles,
) => {
  const separators = Math.max(0, result.tools.length - 1);
  let totalBytes = jsonByteLength({ ...result, tools: [] }) + separators;
  let inputBytes = 0;
  let outputBytes = 0;
  let largestTool: ToolSize | null = null;
  let largestInput: { name: string; json_bytes: number } | null = null;
  let largestOutput: { name: string; json_bytes: number } | null = null;
  for (const tool of result.tools) {
    const input = jsonByteLength(tool.inputSchema);
    const output =
      tool.outputSchema === undefined ? 0 : jsonByteLength(tool.outputSchema);
    const bytes = jsonByteLength(tool);
    totalBytes += bytes;
    inputBytes += input;
    outputBytes += output;
    if (largestTool === null || bytes > largestTool.json_bytes)
      largestTool = {
        name: tool.name,
        json_bytes: bytes,
        input_schema_json_bytes: input,
        output_schema_json_bytes: output,
      };
    if (largestInput === null || input > largestInput.json_bytes)
      largestInput = { name: tool.name, json_bytes: input };
    if (
      tool.outputSchema !== undefined &&
      (largestOutput === null || output > largestOutput.json_bytes)
    )
      largestOutput = { name: tool.name, json_bytes: output };
  }
  return {
    profiles,
    complete: result.nextCursor === undefined,
    tools_list_json_bytes: totalBytes,
    input_schema_json_bytes: inputBytes,
    output_schema_json_bytes: outputBytes,
    other_json_bytes: totalBytes - inputBytes - outputBytes,
    largest_tool: largestTool,
    largest_input_schema: largestInput,
    largest_output_schema: largestOutput,
    limitation:
      "UTF-8 JSON bytes in the initial tool list the SDK received. Excludes transport framing and the JSON-RPC envelope. Client formatting and model token counts vary.",
  };
};
