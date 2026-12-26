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
  glbWithJson,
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

cliTest(
  "reports a truncated DDS payload as a size mismatch through the CLI",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-dds-truncated-cli-");
    const source = join(directory, "cut.dds");
    await writeFile(source, ddsBc7Fixture(1000));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.coverage.status).toBe("unknown");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "dds",
      payload_bytes: 1000,
      expected_payload_bytes: 65_536,
      extent_check: "truncated",
    });
  },
);

cliTest.for([
  {
    label: "a complete R8_UINT payload",
    dxgiFormat: 62,
    payloadBytes: 65_536,
    expected: 65_536,
    extent: "consistent",
  },
  {
    label: "an R8_UINT header with no payload",
    dxgiFormat: 62,
    payloadBytes: 0,
    expected: 65_536,
    extent: "truncated",
  },
  {
    label: "an R1_UNORM payload missing its final byte",
    dxgiFormat: 66,
    payloadBytes: 8_191,
    expected: 8_192,
    extent: "truncated",
  },
  {
    label: "a complete G8R8_G8B8_UNORM payload",
    dxgiFormat: 69,
    payloadBytes: 131_072,
    expected: 131_072,
    extent: "consistent",
  },
  {
    label: "an R8G8_B8G8_UNORM payload with a trailing byte",
    dxgiFormat: 68,
    payloadBytes: 131_073,
    expected: 131_072,
    extent: "trailing-bytes",
  },
  {
    label: "an NV12 header with no payload",
    dxgiFormat: 103,
    payloadBytes: 0,
    expected: null,
    extent: "truncated",
  },
] as const)(
  "checks the DDS extent of $label through the CLI",
  async ({ dxgiFormat, payloadBytes, expected, extent }, { cli }) => {
    const directory = await createTestTempDirectory("rea-dds-extent-cli-");
    const source = join(directory, "texture.dds");
    await writeFile(source, ddsDx10Fixture(dxgiFormat, payloadBytes));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.coverage.status).toBe(
      extent === "consistent" ? "complete" : "unknown",
    );
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "dds",
      dx10: { dxgi_format: dxgiFormat },
      payload_bytes: payloadBytes,
      expected_payload_bytes: expected,
      extent_check: extent,
    });
  },
);

cliTest("refuses a GLB whose first chunk is not JSON", async ({ cli }) => {
  const directory = await createTestTempDirectory("rea-glb-malformed-cli-");
  const source = join(directory, "bad.glb");
  const bytes = glbFixture();
  bytes.write("JSOX", 16, "latin1");
  await writeFile(source, bytes);
  const inspected = await cli.run({
    arguments: ["inspect-artifact", source, "--json"],
  });
  expect(inspected.exitCode).not.toBe(0);
  expect(JSON.stringify(inspected.json)).toContain(
    "the first GLB chunk is not JSON",
  );
});

cliTest(
  "reports a non-object GLB JSON root as invalid with unknown coverage through the CLI",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-glb-array-root-cli-");
    const source = join(directory, "array-root.glb");
    await writeFile(source, glbWithJson("[]", Buffer.alloc(0)));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.coverage.status).toBe("unknown");
    expect(graph.limitations).toContain(
      "The GLB JSON chunk is not a readable JSON object; collection counts were not read.",
    );
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "glb",
      json_status: "invalid",
      extent_check: "consistent",
    });
  },
);
