import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  INTEL_HEX_I32_GAP,
  intelHexRecord,
} from "../../src/domain/firmware/hexRecords.fixture.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactFormatDescriptor } from "../../src/artifacts/artifactFormats.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";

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
  "inventories and extracts $encoding regions through the compiled CLI",
  async ({ encoding, name, text, root, regions }, { cli }) => {
    const directory = await createTestTempDirectory("rea-hex-cli-");
    const source = join(directory, name);
    await writeFile(source, text);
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
    expect(graph.manifest.root_format).toBe(encoding);
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({ kind: "hex-records", encoding, ...root });
    expect(
      graph.occurrences
        .filter((row) => row.logical_path !== ".")
        .map((row) => row.logical_path),
    ).toEqual(Object.keys(regions));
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
        graph.occurrences
          .filter((row) => row.logical_path !== ".")
          .map((row) => [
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
    }
    expect(inspection.next_probes.map((probe) => probe.operation)).toEqual([
      "open_binary",
    ]);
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
    expect(result.containment_verified).toBe(true);
    for (const [path, bytes] of Object.entries(regions))
      expect(
        Buffer.compare(await readFile(join(result.output_root, path)), bytes),
      ).toBe(0);
    expect((await readFile(source)).equals(Buffer.from(text))).toBe(true);
  },
);
