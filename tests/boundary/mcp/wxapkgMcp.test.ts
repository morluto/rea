import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { evidenceResult } from "../../support/mcp/toolResult.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { buildWxapkg, wxapkgEncryptedBytes } from "../../fixtures/wxapkg.js";

it("retains wxapkg facts and encrypted coverage through compiled MCP", async () => {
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
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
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
    const unknown = evidenceResult(unknownReply, artifactInspectionResultSchema)
      .substeps[0]!.evidence.normalized_result;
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
});
