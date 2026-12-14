// distinct-adapter: verifies advertised MCP metadata, absolute-path admission,
// and standalone inspection without activating a deep provider.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { createServer } from "../../../src/server/createServer.js";
import { machoProvenanceFixture } from "../../../src/native/provenance/NativeBuildProvenance.fixture.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

mcpTest(
  "advertises and reads build provenance without executing or changing the image",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("Must not start a deep provider");
    });
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    try {
      const definition = (await client.listTools()).tools.find(
        (tool) => tool.name === "inspect_native_build_provenance",
      );
      if (definition === undefined)
        throw new Error("Missing advertised contract");
      expect(definition.annotations).toMatchObject({
        readOnlyHint: false,
        idempotentHint: true,
      });
      const root = await createTestTempDirectory("rea-build-provenance-mcp-");
      const path = join(root, "app");
      const bytes = machoProvenanceFixture({
        platform: 1,
        minos: 0x000d0000,
        sdk: 0x000e0200,
        tools: [{ tool: 1, version: 0x05dc0100 }],
      });
      await writeFile(path, bytes);
      const response = await client.callTool(
        { name: "inspect_native_build_provenance", arguments: { path } },
        { toolDefinition: definition },
      );
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = toolContract(
        "inspect_native_build_provenance",
      ).outputSchema.parse(response.structuredContent);
      expect(evidence.confidence).toBe("observed");
      expect(evidence.normalized_result).toMatchObject({
        format: "mach-o",
        architecture: "arm64",
      });
      expect(
        evidence.normalized_result.findings.find((row) => row.name === "clang"),
      ).toMatchObject({ kind: "compiler", version: "1500.1.0" });
      expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
      const bad = await client.callTool(
        {
          name: "inspect_native_build_provenance",
          arguments: { path: "relative" },
        },
        { toolDefinition: definition },
      );
      expect(bad.isError).toBe(true);
    } finally {
      await session.close();
    }
  },
  60_000,
);
