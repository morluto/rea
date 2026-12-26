import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { binaryTargetSummary } from "../../../src/application/binary/BinaryTargetSummary.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { psxExe } from "../../../src/domain/psxExe.fixture.js";
import { createServer } from "../../../src/server/createServer.js";
import {
  createCacheProvider,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

mcpTest(
  "opens PS-X EXE as an executable with exact identity and preserves explicit archive inspection",
  async ({ mcp }) => {
    const source = psxExe();
    const directory = await createTestTempDirectory("rea-psx-mcp-");
    const path = join(directory, "synthetic.hop");
    await writeFile(path, source);
    const sha256 = createHash("sha256").update(source).digest("hex");
    const session = createTestBinarySession(createCacheProvider([]));
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    try {
      const schema = await advertisedMcpToolSchemas(client, "open_binary");
      const opened = await client.callTool(
        { name: "open_binary", arguments: { path } },
        { toolDefinition: schema.toolDefinition },
      );
      expect(
        schema.ajv.validate(schema.outputSchema, opened.structuredContent),
        JSON.stringify(schema.ajv.errors),
      ).toBe(true);
      expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
      expect(
        toolContract("open_binary").outputSchema.parse(opened.structuredContent)
          .result,
      ).toMatchObject({
        kind: "executable",
        format: "psx-exe",
        path,
        sha256,
        architecture: "mips",
        entry_point: "0x80010080",
      });
      const statusSchema = await advertisedMcpToolSchemas(
        client,
        "binary_session",
        schema.ajv,
      );
      const status = async () => {
        const response = await client.callTool(
          { name: "binary_session", arguments: {} },
          { toolDefinition: statusSchema.toolDefinition },
        );
        expect(response.isError, JSON.stringify(response.content)).not.toBe(
          true,
        );
        expect(
          statusSchema.ajv.validate(
            statusSchema.outputSchema,
            response.structuredContent,
          ),
          JSON.stringify(statusSchema.ajv.errors),
        ).toBe(true);
        return response.structuredContent;
      };
      expect(await status()).toMatchObject({
        result: {
          open: true,
          kind: "executable",
          format: "psx-exe",
          architecture: "mips",
          entry_point: "0x80010080",
        },
      });
      expect(
        (await client.callTool({ name: "close_binary", arguments: {} }))
          .isError,
      ).not.toBe(true);
      const artifact = await client.callTool({
        name: "inspect_artifact",
        arguments: { path, detail: "complete" },
      });
      expect(artifact.isError, JSON.stringify(artifact.content)).not.toBe(true);
      expect(artifact.structuredContent).toMatchObject({
        subject: {
          identity: { format: "psx-exe", architecture: null, sha256 },
        },
        normalized_result: {
          subject: { root_format: "psx-exe" },
        },
      });
      const archive = await session.open(path, { targetKind: "archive" });
      expect(archive).toMatchObject({
        ok: true,
        value: {
          kind: "archive",
          format: "psx-exe",
          path,
          sha256,
        },
      });
      if (!archive.ok) throw new Error(JSON.stringify(archive.error));
      const legacyOutput = { result: binaryTargetSummary(archive.value) };
      expect(legacyOutput.result).toMatchObject({
        kind: "archive",
        format: "psx-exe",
        architecture: null,
      });
      expect(
        schema.ajv.validate(schema.outputSchema, legacyOutput),
        JSON.stringify(schema.ajv.errors),
      ).toBe(true);
      expect(await status()).toMatchObject({
        result: {
          open: true,
          kind: "archive",
          format: "psx-exe",
          architecture: null,
        },
      });
      expect(
        (await client.callTool({ name: "close_binary", arguments: {} }))
          .isError,
      ).not.toBe(true);
      expect((await readFile(path)).equals(source)).toBe(true);
      const truncated = join(directory, "truncated.psx");
      await writeFile(truncated, psxExe({ textBytes: 0, textSize: 0x1000 }));
      const partial = await client.callTool({
        name: "inspect_artifact",
        arguments: { path: truncated, detail: "complete" },
      });
      expect(partial.isError, JSON.stringify(partial.content)).not.toBe(true);
      const inventory = toolContract("inspect_artifact").outputSchema.parse(
        partial.structuredContent,
      );
      expect(inventory.subject.identity).toMatchObject({
        format: "psx-exe",
        architecture: null,
      });
      const inspection = inventory.normalized_result;
      if (!("substeps" in inspection))
        throw new Error("Expected a complete artifact inspection");
      expect(inspection.next_probes).not.toContainEqual(
        expect.objectContaining({ operation: "open_binary" }),
      );
      expect(inspection.substeps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            evidence: expect.objectContaining({
              normalized_result: expect.objectContaining({
                occurrences: expect.arrayContaining([
                  expect.objectContaining({
                    logical_path: ".",
                    format_metadata: expect.objectContaining({
                      text: { address: 0x80010000, size: 0x1000 },
                      size_agrees: false,
                    }),
                  }),
                  expect.objectContaining({
                    logical_path: "header.bin",
                    source_location: { offset: 0, length: 0x800 },
                  }),
                ]),
              }),
            }),
          }),
        ]),
      );
      const failure = await client.callTool({
        name: "open_binary",
        arguments: { path: truncated },
      });
      expect(parseMcpToolError(failure).error).toMatchObject({
        code: "target_unavailable",
        details: { constraint: "file_format_rejected" },
        remediation: { action: expect.stringContaining("inspect_artifact") },
      });
    } finally {
      await session.close();
    }
  },
);
