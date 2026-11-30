import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  inspectInventorySummary,
  inspectRetainedOccurrences,
} from "../../fixtures/artifactInventoryMcp.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import {
  cpioArchive,
  gzipCpioArchive,
  INITRAMFS_MEMBERS,
  MICROCODE_MEMBERS,
} from "../../../src/artifacts/cpio/cpio.fixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";

it("exposes initramfs segments, paged members and extraction through MCP", async () => {
  const root = await createTestTempDirectory("rea-cpio-mcp-");
  const path = join(root, "initramfs.img");
  await writeFile(
    path,
    Buffer.concat([
      cpioArchive(MICROCODE_MEMBERS),
      gzipCpioArchive(INITRAMFS_MEMBERS),
    ]),
  );
  const { call } = await connectLocalToolsMcp({
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  });
  let outputRoot: string | undefined;
  try {
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    const summary = await inspectInventorySummary(call);
    expect(summary.summary.root_format_metadata).toMatchObject({
      kind: "cpio",
      member_count: 8,
      segments: [
        { compression: "none", member_count: 4 },
        { compression: "gzip", member_count: 4 },
      ],
    });
    const view = await inspectRetainedOccurrences(
      call,
      summary.parent_evidence_id,
      {
        logical_paths: ["bin/busybox"],
        fields: ["logical_path", "executable", "format_metadata"],
      },
    );
    expect(view).toMatchObject({
      kind: "inventory",
      items: [
        expect.objectContaining({
          logical_path: "bin/busybox",
          executable: true,
          format_metadata: expect.objectContaining({
            kind: "cpio-entry",
            segment: 1,
            dialect: "newc",
            mode: 0o755,
          }),
        }),
      ],
    });
    const extracted = await call("extract_artifact", {});
    expect(extracted.isError, JSON.stringify(extracted)).not.toBe(true);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.structuredContent).normalized_result,
    );
    outputRoot = result.output_root;
    expect(
      await readFile(
        join(result.output_root, "kernel/x86/microcode/GenuineIntel.bin"),
        "utf8",
      ),
    ).toBe("microcode-not-really");
    await call("close_binary", {});
  } finally {
    if (outputRoot !== undefined)
      await rm(outputRoot, { recursive: true, force: true });
  }
});
