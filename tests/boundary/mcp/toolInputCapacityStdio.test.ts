import { join } from "node:path";
import { expect, it } from "vitest";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";

it("applies the selected input allowance through the public deferred stdio entry point", async () => {
  const root = await createTestTempDirectory("rea-input-capacity-stdio-");
  const { client } = await connectLocalToolsMcp({
    NODE_OPTIONS: "--max-old-space-size=3072",
    REA_MCP_MAX_INPUT_ELEMENTS: "8192",
  });
  const result = await client.callTool({
    name: "compare_bundles",
    arguments: {
      left_bundle_path: join(root, "absent-left"),
      right_bundle_path: join(root, "absent-right"),
      record_pairs: Array.from({ length: 8192 }, () => 0),
    },
  });
  const { error } = parseMcpToolError(result);
  expect(error.code).toBe("resource_constraint");
  expect(error.details).toMatchObject({
    resource: "transport",
    reported_limits: { max_input_elements: 8192 },
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(4096);
  await client.ping();
  const healthy = await client.callTool({
    name: "inspect_analysis_settings",
    arguments: {},
  });
  expect(healthy.isError).not.toBe(true);
});
