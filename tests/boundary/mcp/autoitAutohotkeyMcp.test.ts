import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import {
  AU3_CONTAINER_MAGIC,
  autoitAutohotkeySchema,
} from "../../../src/domain/native/autoitAutohotkey.js";
import { peResourceFixture } from "../../../src/domain/pe/peResources.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

// distinct-adapter: MCP checks advertised annotations and source-range Evidence; CLI checks script text, .a3x input and budgeted summaries.
const contract = BINARY_DIAGNOSTICS_TOOL_CONTRACTS.find(
  (item) => item.name === "inspect_autoit_autohotkey",
);
if (contract === undefined)
  throw new Error("Missing inspect_autoit_autohotkey contract");
const completeEvidence = contract.outputSchema.safeExtend({
  normalized_result: autoitAutohotkeySchema,
});

fileInspectionTest(
  "advertises inspect_autoit_autohotkey and identifies an AutoIt overlay",
  async ({ client }) => {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_autoit_autohotkey",
    );
    expect(advertised?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    const root = await createTestTempDirectory("rea-autoit-ahk-mcp-");
    const path = join(root, "compiled.exe");
    const image = peResourceFixture(false, [
      { type: 10, name: 7, language: 1033, payload: Buffer.from("data") },
    ]).bytes;
    const overlay = Buffer.concat([
      AU3_CONTAINER_MAGIC,
      Buffer.from("EA05encrypted"),
    ]);
    await writeFile(path, Buffer.concat([image, overlay]));
    const response = await client.callTool({
      name: "inspect_autoit_autohotkey",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = completeEvidence.parse(response.structuredContent);
    expect(evidence.normalized_result.verdict).toMatchObject({
      status: "identified",
      compiler: "autoit",
    });
    expect(evidence.parameters).toEqual({ path });
    expect(evidence.locations).toEqual([
      { kind: "artifact-path", path },
      {
        kind: "file-offset-range",
        start: image.length,
        end: image.length + overlay.length,
      },
    ]);
  },
);
