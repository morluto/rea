import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { evidenceResult } from "../../support/mcp/toolResult.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { buildUnityFs } from "../../fixtures/unityfs.js";

it.each(["compact"] as const)(
  "retains UnityFS facts and unsupported content through compiled MCP (%s)",
  async (profile) => {
    const root = await createTestTempDirectory("rea-unity-mcp-");
    const path = join(root, "bundle");
    const payload = Buffer.from("serialized bytes");
    await writeFile(path, buildUnityFs([{ path: "CAB", data: payload }]));
    const { call } = await connectLocalToolsMcp({
      REA_MCP_INPUT_SCHEMA_PROFILE: profile,
    });
    let outputRoot: string | undefined;
    try {
      expect((await call("open_binary", { path })).isError).not.toBe(true);
      const reply = await call("inspect_artifact", {});
      const inspection = evidenceResult(reply, artifactInspectionResultSchema);
      expect(
        inspection.substeps[0]!.evidence.normalized_result.occurrences,
      ).toContainEqual(
        expect.objectContaining({
          logical_path: "CAB",
          hash_status: "verified",
          source_location: null,
        }),
      );
      const extracted = await call("extract_artifact", {});
      const result = evidenceResult(extracted, artifactExtractionResultSchema);
      outputRoot = result.output_root;
      expect((await readFile(join(outputRoot, "CAB"))).equals(payload)).toBe(
        true,
      );
      await call("close_binary", {});
      await writeFile(
        path,
        buildUnityFs([{ path: "CAB", data: payload }], {
          engineVersion: "0.0.0",
          flags: 0x243,
        }),
      );
      await call("open_binary", { path });
      const unknownReply = await call("inspect_artifact", {});
      const unknown = evidenceResult(
        unknownReply,
        artifactInspectionResultSchema,
      ).substeps[0]!.evidence.normalized_result;
      expect(unknown.coverage).toMatchObject({ status: "unknown" });
      expect(unknown.occurrences).toMatchObject([
        {
          format_metadata: {
            directory_status: "unsupported-layout",
            block_count: null,
            data_start: null,
          },
        },
      ]);
      const refusedOutput = join(root, "unsupported-output");
      const refused = await call("extract_artifact", {
        output_root: refusedOutput,
      });
      expect(parseMcpToolError(refused).error).toMatchObject({
        code: "unsupported_target",
        details: { operation: "extract_artifact", path },
      });
      await expect(lstat(refusedOutput)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await call("close_binary", {});
      await writeFile(
        path,
        buildUnityFs([{ path: "CAB-lzma", data: payload }], {
          blockCompression: 1,
        }),
      );
      await call("open_binary", { path });
      const lzmaReply = await call("inspect_artifact", {});
      const lzma = evidenceResult(lzmaReply, artifactInspectionResultSchema)
        .substeps[0]!.evidence.normalized_result;
      expect(lzma.coverage).toMatchObject({ status: "complete" });
      expect(lzma.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: "CAB-lzma",
          hash_status: "verified",
        }),
      );
      await call("close_binary", {});
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
    }
  },
);
