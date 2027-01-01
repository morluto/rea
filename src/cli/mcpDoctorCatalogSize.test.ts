import { describe, expect, it } from "vitest";

import { measureMcpDoctorCatalog } from "./mcpDoctorCatalogSize.js";

describe("MCP doctor catalog byte accounting", () => {
  const profiles = {
    tool_catalog: "full",
    input_schema: "compact",
    output_schema: "off",
  } as const;

  it("counts escaped UTF-8 and ranks tools separately from their schemas", () => {
    const verbose = {
      name: "descriptive-tool",
      description: `${"x".repeat(8190)}😀\\\n"汉字${"🛠".repeat(4096)}`,
      inputSchema: { type: "object" as const },
    };
    const schemaHeavy = {
      name: "schema-tool",
      inputSchema: { type: "object" as const, description: '多字节\\\n"' },
      outputSchema: { type: "object" as const, description: "output😀" },
    };
    const result = {
      tools: [verbose, schemaHeavy],
      _meta: { source: "含有元数据😀" },
    };
    const bytes = (value: unknown) =>
      Buffer.byteLength(JSON.stringify(value), "utf8");
    const input = bytes(verbose.inputSchema) + bytes(schemaHeavy.inputSchema);
    const output = bytes(schemaHeavy.outputSchema);
    expect(measureMcpDoctorCatalog(result, profiles)).toMatchObject({
      complete: true,
      tools_list_json_bytes: bytes(result),
      input_schema_json_bytes: input,
      output_schema_json_bytes: output,
      other_json_bytes: bytes(result) - input - output,
      largest_tool: {
        name: verbose.name,
        json_bytes: bytes(verbose),
        input_schema_json_bytes: bytes(verbose.inputSchema),
        output_schema_json_bytes: 0,
      },
      largest_input_schema: {
        name: schemaHeavy.name,
        json_bytes: bytes(schemaHeavy.inputSchema),
      },
      largest_output_schema: { name: schemaHeavy.name, json_bytes: output },
    });
  });

  it("distinguishes an observed empty catalog from failed discovery and unobserved output schemas", () => {
    const result = { tools: [] };
    expect(measureMcpDoctorCatalog(result, profiles)).toMatchObject({
      complete: true,
      tools_list_json_bytes: Buffer.byteLength(JSON.stringify(result)),
      input_schema_json_bytes: 0,
      output_schema_json_bytes: 0,
      largest_tool: null,
      largest_input_schema: null,
      largest_output_schema: null,
    });
  });

  it("marks a list with a continuation cursor incomplete", () => {
    const result = { tools: [], nextCursor: "next-page" };
    expect(measureMcpDoctorCatalog(result, profiles)).toMatchObject({
      complete: false,
      tools_list_json_bytes: Buffer.byteLength(JSON.stringify(result)),
    });
  });
});
