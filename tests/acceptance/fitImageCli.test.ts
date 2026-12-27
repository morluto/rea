import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import {
  inspectInventorySummary,
  inspectRetainedOccurrences,
} from "../fixtures/artifactInventoryMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { callOk, evidenceResult } from "../support/mcp/toolResult.js";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  FIT_DEVICETREE,
  FIT_EMBEDDED,
  FIT_EXTERNAL,
  FIT_KERNEL,
  fitFixture,
} from "../../src/artifacts/fit/FitImage.fixture.js";
import {
  devicetreeFixture,
  dtString,
  type FixtureNode,
} from "../../src/domain/firmware/devicetree.fixture.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";

cliTest(
  "reports coverage for a FIT with memory reservations",
  async ({ cli }) => {
    const directory = await createTestTempDirectory(
      "rea-fit-reservations-cli-",
    );
    const source = join(directory, "boot.itb");
    const data = Buffer.from("kernel");
    await writeFile(
      source,
      fitFixture({
        images: [{ name: "kernel", data }],
        memoryReservations: [
          { address: 0x8000_0000n, size: 0x1000n },
          { address: 0xa000_0000n, size: 0x2000n },
        ],
      }),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("fit");
    expect(graph.occurrences.map(({ logical_path }) => logical_path)).toEqual([
      ".",
      "images/kernel.bin",
    ]);
    expect(graph.coverage.status).toBe("unknown");
    expect(graph.limitations).toContainEqual(
      expect.stringMatching(
        /2 memory reservations.*offset 40.*inspect_devicetree/u,
      ),
    );
    const devicetree = await cli.run({
      arguments: ["inspect-devicetree", source, "--json"],
    });
    expect(devicetree.exitCode, devicetree.stderr).toBe(0);
    expect(parseEvidence(devicetree.json).normalized_result).toMatchObject({
      reservations: [
        { offset: 40, address: "0x80000000", size: "0x1000" },
        { offset: 56, address: "0xa0000000", size: "0x2000" },
      ],
    });
  },
);

cliTest(
  "recognizes FIT after a large root property through CLI and MCP",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-fit-prefix-");
    const source = join(directory, "firmware");
    const bytes = devicetreeFixture({
      name: "",
      properties: { description: dtString("a".repeat(5000)) },
      children: [
        {
          name: "images",
          children: [{ name: "kernel", properties: { data: FIT_KERNEL } }],
        },
      ],
    });
    expect(bytes.indexOf(Buffer.from("images\0"))).toBeGreaterThan(4096);
    await writeFile(source, bytes);
    const { graph } = readArtifactInspection(
      await cli.run({ arguments: ["inspect-artifact", source, "--json"] }),
    );
    expect(graph.manifest.root_format).toBe("fit");
    expect(graph.occurrences.map((row) => row.logical_path)).toEqual([
      ".",
      "images/kernel.bin",
    ]);
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: source });
    try {
      const { summary } = await inspectInventorySummary(call);
      expect(summary.root_format_metadata).toMatchObject({ kind: "fit" });
    } finally {
      await callOk(call, "close_binary");
    }
  },
);

const cases = [
  { mode: "embedded", bytes: FIT_EMBEDDED },
  { mode: "external", bytes: FIT_EXTERNAL },
] as const;

cliTest.for(cases)(
  "compares $mode FIT inventories and extracted bytes across CLI and MCP",
  async ({ bytes }, { cli }) => {
    const directory = await createTestTempDirectory("rea-fit-cli-");
    const source = join(directory, "boot.itb");
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { inspection, graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("fit");
    const root = graph.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    expect(root).toMatchObject({
      kind: "fit",
      description: "Test FIT",
      default_configuration: "conf-1",
    });
    expect(
      graph.occurrences
        .filter((row) => row.logical_path !== ".")
        .map((row) => row.logical_path)
        .sort(),
    ).toEqual(["images/fdt-1.bin", "images/kernel.bin"]);
    expect(inspection.next_probes.map((probe) => probe.operation)).toEqual([
      "inspect_devicetree",
      "open_binary",
    ]);
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    const result = readTemporaryArtifactExtraction(extracted);
    expect(result.containment_verified).toBe(true);
    const kernelPath = "images/kernel.bin";
    const kernel = graph.occurrences.find(
      (row) => row.logical_path === kernelPath,
    )?.format_metadata;
    expect(kernel).toMatchObject({
      kind: "fit-image",
      name: "kernel",
      type: "kernel",
      arch: "arm64",
    });
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: source });
    try {
      const summary = await inspectInventorySummary(call);
      expect(summary.summary.root_format_metadata).toEqual(root);
      const view = await inspectRetainedOccurrences(
        call,
        summary.parent_evidence_id,
        {
          logical_paths: [kernelPath],
          fields: ["logical_path", "format_metadata"],
        },
      );
      expect(view).toMatchObject({
        kind: "inventory",
        items: [{ logical_path: kernelPath, format_metadata: kernel }],
      });
      const mcp = evidenceResult(
        await call("extract_artifact", {}),
        artifactExtractionResultSchema,
      );
      onTestFinished(() =>
        rm(mcp.output_root, { recursive: true, force: true }),
      );
      expect(mcp.containment_verified).toBe(true);
      for (const [path, data] of [
        [kernelPath, FIT_KERNEL],
        ["images/fdt-1.bin", FIT_DEVICETREE],
      ] as const) {
        const cliBytes = await readFile(join(result.output_root, path));
        expect(cliBytes.equals(data)).toBe(true);
        const mcpBytes = await readFile(join(mcp.output_root, path));
        expect(mcpBytes.equals(cliBytes)).toBe(true);
      }
    } finally {
      await callOk(call, "close_binary");
    }
  },
);

cliTest("reports the fixed FIT devicetree depth limit", async ({ cli }) => {
  const directory = await createTestTempDirectory("rea-fit-depth-cli-");
  const source = join(directory, "boot.itb");
  const inspect = async (depth: number) => {
    let metadata: FixtureNode = { name: "leaf" };
    for (let level = 2; level < depth; level++)
      metadata = { name: "nested", children: [metadata] };
    await writeFile(
      source,
      devicetreeFixture({
        name: "",
        children: [
          {
            name: "images",
            children: [{ name: "kernel", properties: { data: FIT_KERNEL } }],
          },
          metadata,
        ],
      }),
    );
    return await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
  };
  const admitted = await inspect(64);
  const { graph } = readArtifactInspection(admitted);
  expect(graph.manifest.root_format).toBe("fit");

  const refused = await inspect(65);
  expect(refused.json).toMatchObject({
    code: "partial",
    retryable: false,
    details: {
      boundary: "capacity",
      detail: expect.stringContaining("fixed max_depth"),
      reported_limits: { boundary: "max_depth", maximum: 64 },
    },
  });
});

cliTest(
  "reports the same FIT kernel CRC failure through CLI and MCP",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-fit-invalid-cli-");
    const source = join(directory, "boot.itb");
    const bytes = Buffer.from(FIT_EXTERNAL);
    const kernel = bytes.indexOf(FIT_KERNEL);
    bytes[kernel] = (bytes[kernel] ?? 0) ^ 1;
    await writeFile(source, bytes);
    const result = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(result.exitCode).not.toBe(0);
    const detail = "FIT image kernel hash-1 crc32 does not match";
    expect(result.stdout + result.stderr).toContain(detail);
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: source });
    try {
      const invalid = await call("inspect_artifact", {});
      expect(parseMcpToolError(invalid).error).toMatchObject({
        category: "integrity_mismatch",
        details: {
          reason: "integrity",
          detail: expect.stringContaining(detail),
        },
      });
    } finally {
      await callOk(call, "close_binary");
    }
  },
);
