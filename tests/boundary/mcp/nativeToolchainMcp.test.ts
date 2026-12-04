import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { elfImage } from "../../../src/native/dwarf/DwarfUnits.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

const nativeToolchainContract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "identify_native_toolchain",
);

fileInspectionTest(
  "advertises identify_native_toolchain and identifies a toolchain",
  async ({ client }) => {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "identify_native_toolchain",
    );
    expect(advertised?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    const root = await createTestTempDirectory("rea-native-toolchain-mcp-");
    const path = join(root, "program");
    const body = Buffer.from(
      "\0std.builtin.default_panic\0attempt to unwrap error\0",
    );
    await writeFile(path, elfImage({ sections: [{ name: ".rodata", body }] }));
    const response = await client.callTool({
      name: "identify_native_toolchain",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = nativeToolchainContract.outputSchema.parse(
      response.structuredContent,
    );
    expect(evidence.normalized_result.verdict).toMatchObject({
      language: "zig",
      confidence: "high",
      version: null,
    });
    expect(evidence.parameters).toEqual({ path });
    // The ELF64 fixture places .rodata after its header and three section headers.
    const rodata = 64 + 3 * 64;
    const first = rodata + 1;
    const second = first + "std.builtin.default_panic".length + 1;
    expect(evidence.locations).toEqual([
      { kind: "artifact-path", path },
      {
        kind: "file-offset-range",
        start: first,
        end: first + "std.builtin.default_panic".length,
      },
      {
        kind: "file-offset-range",
        start: second,
        end: second + "attempt to unwrap error".length,
      },
    ]);
  },
);
