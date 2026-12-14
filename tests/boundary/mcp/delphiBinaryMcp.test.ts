import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { delphiBinarySchema } from "../../../src/domain/native/delphiBinary.js";
import {
  delphiPeFixture,
  dfmStream,
} from "../../../src/domain/native/delphiBinary.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

// distinct-adapter: MCP checks tool annotations and file-offset Evidence for PE32+.
// CLI checks relative-path resolution and budgeted stdout.
const completeEvidence = toolContract(
  "inspect_delphi_binary",
).outputSchema.safeExtend({ normalized_result: delphiBinarySchema });

fileInspectionTest(
  "advertises inspect_delphi_binary and reads a 64-bit Delphi image",
  async ({ client }) => {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_delphi_binary",
    );
    expect(advertised?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    const root = await createTestTempDirectory("rea-delphi-mcp-");
    const path = join(root, "app.exe");
    const form = dfmStream({ className: "TForm1", name: "Form1" });
    const image = delphiPeFixture({
      plus: true,
      classes: [
        { name: "TObject", unit: "System" },
        { name: "TForm1", parent: "TObject" },
      ],
      resources: [{ name: "TFORM1", payload: form }],
    });
    await writeFile(path, image.bytes);
    const response = await client.callTool({
      name: "inspect_delphi_binary",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = completeEvidence.parse(response.structuredContent);
    expect(evidence.normalized_result).toMatchObject({
      format: "pe32-plus",
      verdict: { status: "identified", producer: null },
      vmt: { layouts: ["win64-25-slot"] },
    });
    const [decoded] = evidence.normalized_result.forms.items;
    expect(evidence.parameters).toEqual({ path });
    expect(evidence.locations).toEqual([
      { kind: "artifact-path", path },
      {
        kind: "file-offset-range",
        start: decoded?.offset,
        end: (decoded?.offset ?? 0) + form.length,
      },
    ]);
  },
);
