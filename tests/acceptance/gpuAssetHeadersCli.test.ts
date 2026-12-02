import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";

import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  ddsBc7Fixture,
  ddsDx10Fixture,
  glbFixture,
  ktx2Fixture,
  ktxFixture,
  ktxPalettedFixture,
} from "../../src/artifacts/gpuAsset/gpuAsset.fixture.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";

const cases = [
  {
    format: "dds",
    name: "texture.dds",
    bytes: ddsBc7Fixture(),
    region: "payload.bin",
  },
  {
    format: "glb",
    name: "model.glb",
    bytes: glbFixture(),
    region: "images/0.png",
  },
  {
    format: "ktx",
    name: "texture.ktx",
    bytes: ktxFixture(),
    region: "levels/0.bin",
  },
  {
    format: "ktx2",
    name: "texture.ktx2",
    bytes: ktx2Fixture(),
    region: "levels/0.bin",
  },
  {
    format: "ktx",
    name: "paletted.ktx",
    bytes: ktxPalettedFixture(),
    region: "levels/0.bin",
  },
] as const;

cliTest.for(cases)(
  "reports $format header facts and extracts its regions through the compiled CLI",
  async ({ format, name, bytes, region }, { cli }) => {
    const directory = await createTestTempDirectory("rea-gpu-asset-cli-");
    const source = join(directory, name);
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(graph.manifest.root_format).toBe(format);
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({ kind: format, extent_check: "consistent" });
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    onTestFinished(() =>
      rm(result.output_root, { recursive: true, force: true }),
    );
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
  "reports a truncated DDS payload as a size mismatch through the CLI",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-dds-truncated-cli-");
    const source = join(directory, "cut.dds");
    await writeFile(source, ddsBc7Fixture(1000));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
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
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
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
    const json = Buffer.from("[]  ", "utf8");
    const header = Buffer.alloc(20);
    header.write("glTF", 0, "latin1");
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(20 + json.length, 8);
    header.writeUInt32LE(json.length, 12);
    header.write("JSON", 16, "latin1");
    await writeFile(source, Buffer.concat([header, json]));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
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
