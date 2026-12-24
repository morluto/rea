import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  inspectInventorySummary,
  inspectRegionInventorySummary,
  inspectRetainedOccurrences,
} from "../fixtures/artifactInventoryMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { callOk, evidenceResult } from "../support/mcp/toolResult.js";
import {
  INTEL_HEX_I32_GAP,
  intelHexRecord,
} from "../../src/domain/firmware/hexRecords.fixture.js";
import { artifactFormatDescriptor } from "../../src/artifacts/artifactFormats.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import {
  artifactExtractionResultSchema,
  type ArtifactInventoryResult,
} from "../../src/domain/artifactGraph.js";

const occurrenceFacts = (inventory: ArtifactInventoryResult) =>
  inventory.occurrences
    .map(
      ({
        logical_path,
        artifact_format,
        hash_status,
        source_location,
        format_metadata,
      }) => ({
        logical_path,
        artifact_format,
        hash_status,
        source_location,
        format_metadata,
      }),
    )
    .toSorted((left, right) =>
      left.logical_path.localeCompare(right.logical_path),
    );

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

const cases = [
  {
    encoding: "intel-hex",
    name: "firmware.hex",
    text: INTEL_HEX_I32_GAP,
    root: { variant: "I32HEX", start_address: 0x0800_0101 },
    regions: {
      "0x08000000-0x0800001f.bin": Buffer.from(
        Array.from({ length: 32 }, (_, index) => index),
      ),
      "0x08000100-0x08000103.bin": Buffer.from("deadbeef", "hex"),
    },
  },
  {
    encoding: "intel-hex",
    name: "linear-crossing.hex",
    text: [
      intelHexRecord(4, 0, [0x08, 0x00]),
      intelHexRecord(0, 0xfffe, [1, 2, 3, 4]),
      intelHexRecord(4, 0, [0xff, 0xff]),
      intelHexRecord(0, 0xfffe, [5, 6, 7, 8]),
      intelHexRecord(1, 0),
      "",
    ].join("\n"),
    root: { variant: "I32HEX" },
    regions: {
      "0x00000000-0x00000001.bin": Buffer.from([7, 8]),
      "0x0800fffe-0x08010001.bin": Buffer.from([1, 2, 3, 4]),
      "0xfffffffe-0xffffffff.bin": Buffer.from([5, 6]),
    },
  },
  {
    encoding: "srec",
    name: "firmware.s37",
    text: "S309FEDCBA98DEADBEEF92\nS705FEDCBA98CE\n",
    root: {
      variant: "S37",
      start_address: 0xfedc_ba98,
      start_address_record: "S7",
    },
    regions: {
      "0xfedcba98-0xfedcba9b.bin": Buffer.from("deadbeef", "hex"),
    },
  },
] as const;

cliTest.for(cases)(
  "compares $name regions across CLI, MCP extraction and retained evidence",
  async ({ encoding, name, text, root, regions }, { cli }) => {
    const directory = await createTestTempDirectory("rea-hex-cli-");
    const source = join(directory, name);
    await writeFile(source, text);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { inspection, graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe(encoding);
    expect(graph.coverage.status).toBe("complete");
    const metadata = graph.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    expect(metadata).toMatchObject({ kind: "hex-records", encoding, ...root });
    const children = graph.occurrences.filter(
      (row) => row.logical_path !== ".",
    );
    expect(children.map((row) => row.logical_path)).toEqual(
      Object.keys(regions),
    );
    if (encoding === "intel-hex") {
      expect(graph.coverage.scope).toBe("container-entries");
      const limitation = artifactFormatDescriptor(encoding)?.readerLimitation;
      if (limitation === undefined)
        throw new Error("Missing format limitation");
      expect(graph.limitations).toContain(limitation);
      expect(limitation).toMatch(
        /not establish.*CPU.*byte order.*memory map.*start address.*executable/iu,
      );
      expect(limitation).toMatch(/gaps.*unwritten.*not zero/iu);
    }
    if (name === "firmware.hex") {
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
      const programProbe = inspection.next_probes[1];
      expect(programProbe?.rationale).toContain(
        "Ask the caller which device the file is for if unknown",
      );
      expect(programProbe?.rationale).toContain(
        "provider_id ghidra, format intel-hex-program, architecture arm, and that architecture_variant",
      );
      expect(programProbe?.rationale).toContain(
        "explicit vector_table_address and omit base_address and entry_point",
      );
      expect(programProbe?.rationale).toMatch(
        /address is unknown, try 0x8000000\. REA refuses/u,
      );
      expect(programProbe?.rationale).toMatch(
        /inspect_native_load_image.*Reset.*entry\.address/u,
      );
    }
    expect(inspection.next_probes).toEqual([
      expect.objectContaining({
        operation: "extract_artifact",
        authority: "artifact-bytes",
      }),
      ...(name === "firmware.hex"
        ? [
            expect.objectContaining({
              operation: "open_binary",
              authority: "native-analysis-provider",
            }),
          ]
        : []),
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
      expect((await readFile(source)).equals(Buffer.from(text))).toBe(true);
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

cliTest(
  "retains and extracts a high-address S28 region and rejects a reserved S4 record through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-s28-mcp-");
    const path = join(root, "firmware.s28");
    const bytes = Buffer.from("S208FEDCBADEADBEEF2B\nS804FEDCBA67\n");
    await writeFile(path, bytes);
    const cliInspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    const { graph } = readArtifactInspection(cliInspected);
    const cliRoot = await extractCliRegions(cli, path, root);
    const call = await cli.sharedMcpCall!();
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    let outputRoot: string | undefined;
    try {
      const inspection = evidenceResult(
        await call("inspect_artifact", {}),
        artifactInspectionResultSchema,
      );
      const inventory = inspection.substeps[0]!.evidence.normalized_result;
      expect(inventory.manifest.root_format).toBe(graph.manifest.root_format);
      expect(occurrenceFacts(inventory)).toEqual(occurrenceFacts(graph));

      const { parent_evidence_id, summary } =
        await inspectInventorySummary(call);
      expect(summary.manifest.root_format).toBe(graph.manifest.root_format);
      expect(summary.root_format_metadata).toEqual(
        graph.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      );
      expect(summary.root_format_metadata).toMatchObject({
        kind: "hex-records",
        encoding: "srec",
        variant: "S28",
        lowest_address: 0xfe_dcba,
        highest_address: 0xfe_dcbd,
        start_address: 0xfe_dcba,
        start_address_record: "S8",
      });

      const region = "0x00fedcba-0x00fedcbd.bin";
      const extracted = await call("extract_artifact", {});
      const result = evidenceResult(extracted, artifactExtractionResultSchema);
      outputRoot = result.output_root;
      expect(result.containment_verified).toBe(true);
      const cliBytes = await readFile(join(cliRoot, region));
      expect(cliBytes.equals(Buffer.from("deadbeef", "hex"))).toBe(true);
      const mcpBytes = await readFile(join(outputRoot, region));
      expect(mcpBytes.equals(cliBytes)).toBe(true);
      expect((await readFile(path)).equals(bytes)).toBe(true);
      await unlink(path);

      const view = await inspectRetainedOccurrences(call, parent_evidence_id, {
        logical_paths: [region],
        fields: ["logical_path", "format_metadata"],
      });
      expect(view).toMatchObject({
        kind: "inventory",
        items: [
          {
            logical_path: region,
            format_metadata: {
              kind: "hex-record-region",
              start_address: 0xfe_dcba,
              end_address: 0xfe_dcbd,
              length: 4,
            },
          },
        ],
      });

      const invalidPath = join(root, "reserved.srec");
      await writeFile(invalidPath, "S208FEDCBADEADBEEF2B\nS4030000FC\n");
      const rejection = {
        code: "unsupported_target",
        details: {
          operation: "inspect_artifact",
          path: invalidPath,
          reason: expect.stringContaining("line 2: reserved record type S4"),
          failure_kind: "malformed",
        },
      };
      const rejected = await cli.run({
        arguments: ["inspect-artifact", invalidPath, "--json"],
      });
      expect(rejected.exitCode).toBe(1);
      expect(rejected.json).toMatchObject(rejection);
      const invalidTarget = await call("open_binary", { path: invalidPath });
      expect(invalidTarget.isError, JSON.stringify(invalidTarget)).not.toBe(
        true,
      );
      const invalid = parseMcpToolError(await call("inspect_artifact", {}));
      expect(invalid.error).toMatchObject(rejection);
      expect(JSON.stringify(invalid)).toContain(
        "line 2: reserved record type S4",
      );
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
      const closed = await call("close_binary", {});
      expect(closed.isError, JSON.stringify(closed)).not.toBe(true);
    }
  },
);

cliTest.for([
  {
    reason: "termination is missing",
    text: INTEL_HEX_I32_GAP.replace(/:00000001FF\n$/u, ""),
    status: "unknown",
    termination: "absent",
  },
  {
    reason: "the file uses segmented data addresses",
    text: INTEL_HEX_I32_GAP.replace(
      /^:020000040800F2/u,
      intelHexRecord(2, 0, [0x08, 0x00]),
    ),
    status: "complete",
    termination: "present",
  },
])(
  "suggests only extraction when $reason",
  async ({ text, status, termination }, { cli }) => {
    const directory = await createTestTempDirectory("rea-hex-cli-");
    const source = join(directory, "firmware.hex");
    await writeFile(source, text);
    const response = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { inspection, graph } = readArtifactInspection(response);
    expect(graph.manifest.root_format).toBe("intel-hex");
    expect(graph.coverage.status).toBe(status);
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({ kind: "hex-records", region_count: 2, termination });
    expect(inspection.next_probes).toEqual([
      expect.objectContaining({
        operation: "extract_artifact",
        authority: "artifact-bytes",
      }),
    ]);
  },
);

cliTest.for([false, true])(
  "distinguishes type 03 from segmented data when a segment base is present (%s)",
  async (segmented, { cli }) => {
    const directory = await createTestTempDirectory("rea-hex-start-");
    const path = join(directory, "start.hex");
    const records = [
      ...(segmented ? [intelHexRecord(2, 0, [0, 0])] : []),
      intelHexRecord(0, 512, [0, 32, 0, 32, 1, 32, 0, 0]),
      intelHexRecord(0, 8192, [112, 71]),
      intelHexRecord(3, 0, [0, 0, 32, 1]),
      intelHexRecord(1, 0),
      "",
    ];
    await writeFile(path, records.join("\r\n"));
    const { inspection, graph } = readArtifactInspection(
      await cli.run({ arguments: ["inspect-artifact", path, "--json"] }),
    );
    expect(
      graph.occurrences.find((r) => r.logical_path === ".")?.format_metadata,
    ).toMatchObject({
      variant: "I16HEX",
      start_segment_cs: 0,
      start_segment_ip: 8193,
    });
    expect(inspection.next_probes.map((probe) => probe.operation)).toEqual(
      segmented ? ["extract_artifact"] : ["extract_artifact", "open_binary"],
    );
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
