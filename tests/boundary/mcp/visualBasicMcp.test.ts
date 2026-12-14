import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import {
  VB_HEADER_BYTES,
  visualBasicSchema,
} from "../../../src/domain/native/visualBasic.js";
import {
  vbFixtureOffset,
  visualBasicFixture,
} from "../../../src/native/pe/VisualBasic.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

// distinct-adapter: MCP checks advertised annotations and source-range Evidence.
// CLI checks process output and budgeted-output continuation.
const completeEvidence = toolContract(
  "inspect_visual_basic",
).outputSchema.safeExtend({ normalized_result: visualBasicSchema });

fileInspectionTest(
  "advertises inspect_visual_basic and reads its project",
  async ({ client }) => {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_visual_basic",
    );
    expect(advertised?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    const root = await createTestTempDirectory("rea-visual-basic-mcp-");
    const path = join(root, "legacy.exe");
    const fixture = visualBasicFixture();
    await writeFile(path, fixture.bytes);
    const response = await client.callTool({
      name: "inspect_visual_basic",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = completeEvidence.parse(response.structuredContent);
    expect(evidence.normalized_result).toMatchObject({
      verdict: { status: "identified" },
      compilation: "native",
      header: { project_name: { text: "DemoProject" } },
    });
    expect(evidence.parameters).toEqual({ path });
    const start = vbFixtureOffset(fixture.header);
    expect(evidence.locations).toEqual([
      { kind: "artifact-path", path },
      { kind: "file-offset-range", start, end: start + VB_HEADER_BYTES },
    ]);
  },
);
