import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { join } from "node:path";

import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it } from "vitest";

import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("delivers typed tool failures without violating the advertised success schema over stdio", async () => {
  const root = await createTestTempDirectory("rea-tool-error-schema-");
  const missing = join(root, "not-present.bin");
  const { client, call } = await connectLocalToolsMcp();
  const tools = (await client.listTools()).tools;
  const requests = [
    { name: "list_documents", arguments: {} },
    { name: "open_binary", arguments: { path: missing } },
    {
      name: "analyze_javascript_application",
      arguments: { input_path: missing },
    },
    { name: "inspect_artifact", arguments: {} },
  ];
  for (const request of requests) {
    const tool = tools.find(({ name }) => name === request.name);
    if (tool === undefined)
      throw new Error(`${request.name} omitted its output schema`);
    const reply = await client.callTool(request, { toolDefinition: tool });
    const diagnostic = parseMcpToolError(reply);
    expect(diagnostic.error.message, request.name).not.toBe("");
    if ("path" in request.arguments || "input_path" in request.arguments)
      expect(JSON.stringify(diagnostic), request.name).toContain(
        JSON.stringify(missing).slice(1, -1),
      );
    // The diagnostic travels once, as text, so the advertised success schema
    // never sees it.
    expect(reply.isError, request.name).toBe(true);
    expect(reply.structuredContent, request.name).toBeUndefined();
  }
  const successful = await call("get_evidence_bundle", {});
  expect(successful.isError).not.toBe(true);
  const validate = new Ajv2020({
    strict: false,
    validateFormats: false,
  }).compile(canonicalOutputSchema("get_evidence_bundle"));
  expect(
    validate(successful.structuredContent),
    JSON.stringify(validate.errors),
  ).toBe(true);
  await client.ping();
});
