import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { evidenceResult } from "../../support/mcp/toolResult.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { buildWxapkg, wxapkgEncryptedBytes } from "../../fixtures/wxapkg.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";

it.each(["compact"] as const)(
  "retains wxapkg facts and encrypted coverage through compiled MCP (%s)",
  async (profile) => {
    const root = await createTestTempDirectory("rea-wxapkg-mcp-");
    const path = join(root, "package.wxapkg");
    const payload = Buffer.from("module.exports={};");
    await writeFile(
      path,
      buildWxapkg([
        { path: "app-config.json", data: "{}" },
        { path: "pages/index/index.js", data: payload },
      ]),
    );
    const { call } = await connectLocalToolsMcp({
      REA_MCP_INPUT_SCHEMA_PROFILE: profile,
    });
    let outputRoot: string | undefined;
    try {
      expect((await call("open_binary", { path })).isError).not.toBe(true);
      const reply = await call("inspect_artifact", {});
      const inspection = evidenceResult(reply, artifactInspectionResultSchema);
      const observed = inspection.substeps[0]!.evidence.normalized_result;
      expect(observed.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: "pages/index/index.js",
          hash_status: "verified",
          source_location: expect.objectContaining({
            offset: expect.any(Number),
          }),
        }),
      );
      const extracted = await call("extract_artifact", {});
      const result = evidenceResult(extracted, artifactExtractionResultSchema);
      outputRoot = result.output_root;
      expect(
        (await readFile(join(outputRoot, "pages/index/index.js"))).equals(
          payload,
        ),
      ).toBe(true);
      await call("close_binary", {});
      await writeFile(path, wxapkgEncryptedBytes());
      await call("open_binary", { path });
      const unknownReply = await call("inspect_artifact", {});
      const unknown = evidenceResult(
        unknownReply,
        artifactInspectionResultSchema,
      ).substeps[0]!.evidence.normalized_result;
      expect(unknown.coverage).toMatchObject({ status: "unknown" });
      expect(unknown.occurrences).toMatchObject([
        {
          artifact_format: "wxapkg",
          encrypted: true,
          format_metadata: {
            kind: "wxapkg",
            directory_status: "encrypted",
            file_count: null,
          },
        },
      ]);
      const refused = await call("extract_artifact", {});
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain("cannot be extracted");
      await call("close_binary", {});
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
    }
  },
);

it("refuses a wxapkg member table above artifact_limits.wxapkg.table_bytes and admits it when raised through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-wxapkg-mcp-table-");
  const path = join(root, "package.wxapkg");
  const declaredTableBytes = 17 * 1024 * 1024;
  const header = buildWxapkg([{ path: "a", data: "x" }]);
  header.writeUInt32BE(declaredTableBytes, 5);
  const file = Buffer.alloc(18 + declaredTableBytes);
  header.copy(file);
  await writeFile(path, file);
  const { call } = await connectLocalToolsMcp({});
  expect((await call("open_binary", { path })).isError).not.toBe(true);
  const reply = await call("extract_artifact", {});
  expect(reply.isError, JSON.stringify(reply)).toBe(true);
  const { error } = parseMcpToolError(reply);
  expect(error).toMatchObject({
    retryable: false,
    details: {
      reader_limit: {
        parameter: "artifact_limits.wxapkg.table_bytes",
        effective_value: 16 * 1024 * 1024,
        required_value: declaredTableBytes - 4,
        can_increase: true,
        update_mode: "parameter",
      },
    },
  });
  const raised = await call("extract_artifact", {
    artifact_limits: { wxapkg: { table_bytes: declaredTableBytes } },
  });
  expect(raised.isError, JSON.stringify(raised)).toBe(true);
  expect(parseMcpToolError(raised).error.details).not.toHaveProperty(
    "reader_limit",
  );
  await call("close_binary", {});
});

it("reports exact truncation extents for a truncated wxapkg through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-wxapkg-mcp-truncated-");
  const path = join(root, "truncated.wxapkg");
  const full = buildWxapkg([{ path: "a", data: Buffer.alloc(20, 0x61) }]);
  const indexLength = full.readUInt32BE(5);
  const dataLength = full.readUInt32BE(9);
  await writeFile(path, full.subarray(0, full.length - 3));
  const { call } = await connectLocalToolsMcp({});
  expect((await call("open_binary", { path })).isError).not.toBe(true);
  const reply = await call("inspect_artifact", {});
  expect(reply.isError, JSON.stringify(reply)).toBe(true);
  expect(parseMcpToolError(reply).error).toMatchObject({
    code: "unsupported_target",
    details: {
      failure_kind: "truncated",
      format: "wxapkg",
      offset: 18 + indexLength,
      field: "data-region",
      available_bytes: dataLength - 3,
      required_bytes: dataLength,
    },
  });
  await call("close_binary", {});
});
