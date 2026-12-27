import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import {
  inspectInventorySummary,
  inspectRetainedOccurrences,
} from "../fixtures/artifactInventoryMcp.js";
import { callOk } from "../support/mcp/toolResult.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  ddsBc7Fixture,
  ddsDx10Fixture,
  glbFixture,
  ktx2Fixture,
  ktxFixture,
  ktxPalettedFixture,
} from "../../src/artifacts/gpuAsset/gpuAsset.fixture.js";

const cases = [
  {
    format: "dds",
    name: "texture.dds",
    bytes: ddsBc7Fixture(),
    region: "payload.bin",
    role: "payload",
  },
  {
    format: "glb",
    name: "model.glb",
    bytes: glbFixture(),
    region: "images/0.png",
    role: "image",
  },
  {
    format: "ktx",
    name: "texture.ktx",
    bytes: ktxFixture(),
    region: "levels/0.bin",
    role: "level",
  },
  {
    format: "ktx2",
    name: "texture.ktx2",
    bytes: ktx2Fixture(),
    region: "levels/0.bin",
    role: "data-format-descriptor",
  },
  {
    format: "ktx",
    name: "paletted.ktx",
    bytes: ktxPalettedFixture(),
    region: "levels/0.bin",
    role: "level",
  },
] as const;

cliTest.for(cases)(
  "compares $name header and retained region facts across CLI and MCP and extracts its bytes",
  async ({ format, name, bytes, region, role }, { cli }) => {
    const directory = await createTestTempDirectory("rea-gpu-asset-cli-");
    const source = join(directory, name);
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe(format);
    expect(graph.coverage.status).toBe("complete");
    const root = graph.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    expect(root).toMatchObject({ kind: format, extent_check: "consistent" });

    const path = format === "ktx2" ? "dfd.bin" : region;
    const metadata = graph.occurrences.find(
      (row) => row.logical_path === path,
    )?.format_metadata;
    expect(metadata).toMatchObject({ kind: "gpu-asset-region", role });

    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: source });
    try {
      const summary = await inspectInventorySummary(call);
      expect(summary.summary.root_format_metadata).toEqual(root);
      const view = await inspectRetainedOccurrences(
        call,
        summary.parent_evidence_id,
        {
          logical_paths: [path],
          fields: ["logical_path", "format_metadata"],
        },
      );
      expect(view).toMatchObject({
        kind: "inventory",
        items: [{ logical_path: path, format_metadata: metadata }],
      });
    } finally {
      await callOk(call, "close_binary");
    }
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    const result = readTemporaryArtifactExtraction(extracted);
    const row = graph.occurrences.find((item) => item.logical_path === region);
    const range = row?.source_location;
    expect(range).toBeDefined();
    expect(
      Buffer.compare(
        await readFile(join(result.output_root, region)),
        bytes.subarray(range!.offset, range!.offset + range!.length),
      ),
    ).toBe(0);
  },
);

cliTest(
  "reports ambiguous numeric DDS sizing through CLI and MCP",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-dds-ambiguous-cli-");
    const source = join(directory, "numeric.dds");
    const bytes = ddsDx10Fixture(36, 24, { width: 3, height: 2 });
    const header = bytes.subarray(0, 128);
    header.writeUInt32LE(36, 84);
    await writeFile(source, Buffer.concat([header, bytes.subarray(148)]));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.coverage.status).toBe("unknown");
    const root = graph.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    expect(root).toMatchObject({
      kind: "dds",
      four_cc: "$\0\0\0",
      dx10: null,
      expected_payload_bytes: null,
      payload_bytes: 24,
      extent_check: "consistent",
    });

    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: source });
    try {
      const view = await inspectInventorySummary(call);
      expect(view.summary.root_format_metadata).toEqual(root);
    } finally {
      await callOk(call, "close_binary");
    }
  },
);
