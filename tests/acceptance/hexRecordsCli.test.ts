import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  inspectRegionInventorySummary,
  inspectRetainedOccurrences,
} from "../fixtures/artifactInventoryMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { callOk, evidenceResult } from "../support/mcp/toolResult.js";
import { INTEL_HEX_I32_GAP } from "../../src/domain/firmware/hexRecords.fixture.js";
import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";

const extractCliRegions = async (
  cli: TestCli,
  source: string,
  directory: string,
) => {
  const extracted = await cli.run({
    arguments: ["extract-artifact", source, "--json"],
    environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
  });
  const result = readTemporaryArtifactExtraction(extracted);
  expect(result.containment_verified).toBe(true);
  return result.output_root;
};

const regions = {
  "0x08000000-0x0800001f.bin": Buffer.from(
    Array.from({ length: 32 }, (_, index) => index),
  ),
  "0x08000100-0x08000103.bin": Buffer.from("deadbeef", "hex"),
};

cliTest(
  "compares Intel HEX regions across CLI, MCP extraction and retained evidence",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-hex-cli-");
    const source = join(directory, "firmware.hex");
    await writeFile(source, INTEL_HEX_I32_GAP);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { inspection, graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("intel-hex");
    expect(graph.coverage.status).toBe("complete");
    const metadata = graph.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    expect(metadata).toMatchObject({
      kind: "hex-records",
      encoding: "intel-hex",
      variant: "I32HEX",
      start_address: 0x0800_0101,
    });
    const children = graph.occurrences.filter(
      (row) => row.logical_path !== ".",
    );
    expect(children.map((row) => row.logical_path)).toEqual(
      Object.keys(regions),
    );
    expect(
      graph.occurrences.find((row) => row.logical_path === "."),
    ).toMatchObject({
      artifact_kind: "container",
      format_metadata: { region_count: 2 },
    });
    expect(
      children.map((row) => [
        row.logical_path,
        row.declared_size,
        row.format_metadata,
      ]),
    ).toEqual([
      [
        "0x08000000-0x0800001f.bin",
        32,
        {
          kind: "hex-record-region",
          start_address: 0x0800_0000,
          end_address: 0x0800_001f,
          length: 32,
          record_count: 2,
          first_line: 2,
          last_line: 3,
        },
      ],
      [
        "0x08000100-0x08000103.bin",
        4,
        {
          kind: "hex-record-region",
          start_address: 0x0800_0100,
          end_address: 0x0800_0103,
          length: 4,
          record_count: 1,
          first_line: 4,
          last_line: 4,
        },
      ],
    ]);
    const cliRoot = await extractCliRegions(cli, source, directory);
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: source });
    try {
      const { summary, parent_evidence_id } =
        await inspectRegionInventorySummary(call, inspection);
      expect(summary.manifest.root_format).toBe(graph.manifest.root_format);
      expect(summary.root_format_metadata).toEqual(metadata);
      const mcp = evidenceResult(
        await call("extract_artifact", {}),
        artifactExtractionResultSchema,
      );
      onTestFinished(() =>
        rm(mcp.output_root, { recursive: true, force: true }),
      );
      expect(mcp.containment_verified).toBe(true);
      for (const [path, bytes] of Object.entries(regions)) {
        const cliBytes = await readFile(join(cliRoot, path));
        expect(cliBytes.equals(bytes)).toBe(true);
        const mcpBytes = await readFile(join(mcp.output_root, path));
        expect(mcpBytes.equals(cliBytes)).toBe(true);
      }
      expect(
        (await readFile(source)).equals(Buffer.from(INTEL_HEX_I32_GAP)),
      ).toBe(true);
      await unlink(source);
      const view = await inspectRetainedOccurrences(call, parent_evidence_id, {
        logical_paths: Object.keys(regions),
        fields: ["logical_path", "format_metadata"],
      });
      expect(view).toMatchObject({
        kind: "inventory",
        items: children.map(({ logical_path, format_metadata }) => ({
          logical_path,
          format_metadata,
        })),
      });
    } finally {
      await callOk(call, "close_binary");
    }
  },
);

cliTest.skipIf(process.platform === "win32")(
  "names the program format when an engine is asked to read an Intel HEX container",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-hex-program-route-");
    const path = join(root, "firmware.hex");
    await writeFile(path, INTEL_HEX_I32_GAP);
    for (const selection of [["--provider", "ghidra"], []]) {
      const refused = await cli.run({
        arguments: ["list-procedures", path, ...selection, "--json"],
      });
      expect(refused.exitCode, refused.stderr).toBe(1);
      expect(refused.json).toMatchObject({
        code: "capability_unavailable",
        retry_class: "change_first",
        remediation: {
          action: expect.stringMatching(
            /--provider ghidra, --target-format "intel-hex-program", --architecture "arm".*--architecture-variant.*--vector-table-address.*inspect-artifact.*path/u,
          ),
        },
        details: { selection_reason: "target_unsupported" },
      });
    }
    const call = await cli.sharedMcpCall!();
    const action = expect.stringMatching(
      /provider_id "ghidra", format "intel-hex-program", architecture "arm".*architecture_variant.*vector_table_address.*inspect_artifact.*path/u,
    ) as unknown;
    const refusal = {
      error: {
        code: "capability_unavailable",
        retry_class: "change_first",
        remediation: { action },
        details: { selection_reason: "target_unsupported" },
      },
    };
    expect(
      parseMcpToolError(
        await call("open_binary", { path, provider_id: "ghidra" }),
      ),
    ).toMatchObject(refusal);
    await callOk(call, "inspect_artifact", { path });
    await callOk(call, "open_binary", { path });
    try {
      expect(
        parseMcpToolError(await call("list_procedures", {})),
      ).toMatchObject(refusal);
    } finally {
      await callOk(call, "close_binary");
    }
  },
);
