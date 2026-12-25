import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { dfuseFile } from "../../src/domain/firmware/dfuse.fixture.js";
import { crc32Complement as dfuCrc } from "../../src/domain/firmware/crc32Complement.js";
import {
  GBL_TAG,
  gblFile,
} from "../../src/domain/firmware/silabsGbl.fixture.js";
import {
  UF2_FLAGS,
  rp2350WorkaroundBlock,
  uf2Block,
  RP2040_FAMILY,
  RP2350_ARM_S_FAMILY,
  patternBytes,
  uf2File,
  uf2Image,
} from "../../src/domain/firmware/uf2.fixture.js";

const RP2040_APP = patternBytes(300, 1);
const RP2350_APP = patternBytes(300, 2);
const FLASH = Uint8Array.from([1, 2, 3, 4]);
const OPTION_BYTES = Uint8Array.from([0xaa, 0x55]);

import {
  inspectRegionInventorySummary,
  inspectRetainedOccurrences,
} from "../fixtures/artifactInventoryMcp.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { callOk, evidenceResult } from "../support/mcp/toolResult.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
const APP = patternBytes(300, 9);
const REGION = "family-0xe48bff56/0x10000000-0x1000012b.bin";
const ABSOLUTE_REGION = "family-0xe48bff57/0x10ffff00-0x10ffffff.bin";

const cases = [
  {
    format: "uf2",
    name: "universal.uf2",
    bytes: uf2File([
      ...uf2Image(RP2040_FAMILY, 0x1000_0000, RP2040_APP),
      ...uf2Image(RP2350_ARM_S_FAMILY, 0x1000_0000, RP2350_APP),
    ]),
    root: { kind: "uf2", family_count: 2, region_count: 2 },
    regions: {
      "family-0xe48bff56/0x10000000-0x1000012b.bin": RP2040_APP,
      "family-0xe48bff59/0x10000000-0x1000012b.bin": RP2350_APP,
    },
  },
  {
    format: "uf2",
    name: "workaround.uf2",
    bytes: uf2File([
      rp2350WorkaroundBlock(true),
      ...uf2Image(RP2040_FAMILY, 0x1000_0000, APP),
    ]),
    root: {
      kind: "uf2",
      family_count: 2,
      missing_block_count: 0,
      region_count: 2,
    },
    regions: { [REGION]: APP, [ABSOLUTE_REGION]: Buffer.alloc(256, 0xef) },
  },
  {
    format: "dfuse",
    name: "firmware.dfu",
    bytes: dfuseFile({
      targets: [
        {
          alternateSetting: 0,
          name: "Internal Flash",
          elements: [{ address: 0x0800_0000, data: FLASH }],
        },
        {
          alternateSetting: 1,
          name: "Option Bytes",
          elements: [{ address: 0x1fff_c000, data: OPTION_BYTES }],
        },
      ],
    }),
    root: { kind: "dfuse", target_count: 2, element_count: 2 },
    regions: {
      "target-0/element-0-0x08000000-0x08000003.bin": FLASH,
      "target-1/element-0-0x1fffc000-0x1fffc001.bin": OPTION_BYTES,
    },
  },
  {
    format: "silabs-gbl",
    name: "coordinator.gbl",
    bytes: gblFile({
      tags: [
        { id: GBL_TAG.eraseProgram, words: [0x4000], data: FLASH },
        { id: GBL_TAG.eraseProgram, words: [0x4006], data: OPTION_BYTES },
        { id: GBL_TAG.metadata, data: OPTION_BYTES },
      ],
    }),
    root: { kind: "silabs-gbl", program_region_count: 1, tag_count: 5 },
    regions: {
      "metadata-0.bin": OPTION_BYTES,
      "program-0-0x00004000-0x00004007.bin": Uint8Array.from([
        ...FLASH,
        0xff,
        0xff,
        ...OPTION_BYTES,
      ]),
    },
  },
] as const;

cliTest.for(cases)(
  "inventories and extracts $format regions through CLI and compact MCP ($name)",
  async ({ format, name, bytes, root, regions }, { cli }) => {
    const directory = await createTestTempDirectory("rea-firmware-cli-");
    const source = join(directory, name);
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { inspection, graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe(format);
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject(root);
    expect(
      graph.occurrences
        .filter((row) => row.logical_path !== ".")
        .map((row) => row.logical_path),
    ).toEqual(Object.keys(regions));
    const { call } = await connectLocalToolsMcp({
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
    });
    await callOk(call, "open_binary", { path: source });
    try {
      const summary = await inspectRegionInventorySummary(call, inspection);
      expect(summary.summary.root_format_metadata).toEqual(
        graph.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      );
      expect(summary.summary.source_coverage?.status).toBe(
        graph.coverage.status,
      );
      if (name === "workaround.uf2")
        expect(summary.limitations).toContainEqual(
          expect.stringMatching(/RP2350-E10/iu),
        );
      const view = await inspectRetainedOccurrences(
        call,
        summary.parent_evidence_id,
        {
          logical_paths: Object.keys(regions),
          fields: ["logical_path", "format_metadata"],
        },
      );
      if (view.kind !== "inventory")
        throw new Error("Expected retained inventory");
      expect(view.items).toEqual(
        graph.occurrences
          .filter((row) => row.logical_path !== ".")
          .map(
            ({
              artifact_id,
              occurrence_id,
              parent_occurrence_id,
              logical_path,
              format_metadata,
            }) => ({
              artifact_id,
              occurrence_id,
              parent_occurrence_id,
              logical_path,
              format_metadata,
            }),
          ),
      );
      if (name === "workaround.uf2")
        expect(view).toMatchObject({
          items: [
            {
              logical_path: REGION,
              format_metadata: { family_name: "RP2040" },
            },
            { logical_path: ABSOLUTE_REGION },
          ],
        });
      const viaMcp = evidenceResult(
        await call("extract_artifact", {}),
        artifactExtractionResultSchema,
      );
      onTestFinished(() =>
        rm(viaMcp.output_root, { recursive: true, force: true }),
      );
      expect(viaMcp.containment_verified).toBe(true);
      expect(viaMcp.coverage.status).toBe("complete");
      const extracted = await cli.run({
        arguments: ["extract-artifact", source, "--json"],
        environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
      });
      const result = readTemporaryArtifactExtraction(extracted);
      expect(result.containment_verified).toBe(true);

      expect(result.output_root).not.toBe(viaMcp.output_root);
      for (const [path, expected] of Object.entries(regions)) {
        const cliBytes = await readFile(join(result.output_root, path));
        expect(Buffer.compare(cliBytes, expected)).toBe(0);
        expect(
          (await readFile(join(viaMcp.output_root, path))).equals(cliBytes),
        ).toBe(true);
      }
    } finally {
      await callOk(call, "close_binary");
    }
  },
);
cliTest(
  "preserves valid regions while excluding a UF2 payload overlapping MD5 metadata",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-uf2-md5-mcp-");
    const path = join(root, "firmware.uf2");
    const valid = patternBytes(452, 1);
    const plain = patternBytes(476, 2);
    await writeFile(
      path,
      uf2File([
        uf2Block({
          address: 0x1000,
          payload: valid,
          blockNo: 0,
          numBlocks: 3,
          flags: UF2_FLAGS.md5,
        }),
        uf2Block({
          address: 0x2000,
          payload: patternBytes(453, 3),
          blockNo: 1,
          numBlocks: 3,
          flags: UF2_FLAGS.md5,
        }),
        uf2Block({ address: 0x3000, payload: plain, blockNo: 2, numBlocks: 3 }),
      ]),
    );
    const call = await cli.sharedMcpCall!();

    try {
      await callOk(call, "open_binary", { path });
      const inspected = await call("inspect_artifact", {});
      const inspection = evidenceResult(
        inspected,
        artifactInspectionResultSchema,
      );
      const viaCli = readArtifactInspection(
        await cli.run({ arguments: ["inspect-artifact", path, "--json"] }),
      );
      expect(inspection.coverage).toEqual(viaCli.inspection.coverage);
      expect(inspection.coverage.status).toBe("partial");
      expect(inspection.limitations).toContainEqual(
        expect.stringMatching(/invalid.*block 1.*MD5/iu),
      );
      const extracted = await call("extract_artifact", {});
      const result = evidenceResult(extracted, artifactExtractionResultSchema);
      const outputRoot = result.output_root;
      onTestFinished(() => rm(outputRoot, { recursive: true, force: true }));
      expect(result.coverage.status).toBe("unknown");
      expect(
        Buffer.compare(
          await readFile(
            join(outputRoot, "no-family/0x00001000-0x000011c3.bin"),
          ),
          valid,
        ),
      ).toBe(0);
      expect(
        Buffer.compare(
          await readFile(
            join(outputRoot, "no-family/0x00003000-0x000031db.bin"),
          ),
          plain,
        ),
      ).toBe(0);
      await expect(
        readFile(join(outputRoot, "no-family/0x00002000-0x000021c4.bin")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await callOk(call, "close_binary");
    }
  },
);

cliTest.for([0, 0x1234_5678])(
  "matches DfuSe strict refusal and recorded CRC contradictions across CLI and MCP (%i)",
  async (declared, { cli }) => {
    const declaredHex = declared.toString(16).padStart(8, "0");
    const root = await createTestTempDirectory("rea-dfuse-mcp-");
    const path = join(root, "firmware.dfu");
    const valid = dfuseFile({
      targets: [
        {
          alternateSetting: 0,
          name: "Internal Flash",
          elements: [
            { address: 0x0800_0000, data: [1, 2, 3, 4] },
            { address: 0x0800_4000, data: [5, 6] },
          ],
        },
        {
          alternateSetting: 1,
          elements: [{ address: 0x1fff_c000, data: [0xaa, 0x55] }],
        },
      ],
    });
    const computedCrc = valid.readUInt32LE(valid.length - 4);
    const computedHex = computedCrc.toString(16).padStart(8, "0");
    const corrupt = Buffer.from(valid);
    corrupt.writeUInt32LE(declared, corrupt.length - 4);
    await writeFile(path, corrupt);

    const strict = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(strict.exitCode).toBe(1);
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path });
    try {
      const rejected = parseMcpToolError(await call("inspect_artifact", {}));
      for (const error of [strict.json, rejected.error]) {
        expect(error).toMatchObject({
          code: "artifact_integrity_mismatch",
          details: {
            logical_path: ".",
            algorithm: "dfu-crc32",
            declared_crc32: declaredHex,
            calculated_crc32: computedHex,
            unpacked: false,
          },
        });
      }
      const continued = readArtifactInspection(
        await cli.run({
          arguments: [
            "inspect-artifact",
            path,
            "--integrity-policy",
            "record-and-continue",
            "--json",
          ],
        }),
      );
      const recorded = await call("inspect_artifact", {
        integrity_policy: "record-and-continue",
      });
      const inspection = evidenceResult(
        recorded,
        artifactInspectionResultSchema,
      );
      expect(inspection.contradictions).toEqual([
        expect.objectContaining({
          algorithm: "dfu-crc32",
          declared_crc32: declaredHex,
        }),
      ]);
      const graph = artifactInventoryResultSchema.parse(
        inspection.substeps[0]?.evidence.normalized_result,
      );
      expect(graph.integrity_contradictions).toEqual(
        continued.graph.integrity_contradictions,
      );
      expect(inspection.contradictions).toEqual(
        continued.inspection.contradictions,
      );
      const rootOccurrence = graph.occurrences.find(
        (row) => row.logical_path === ".",
      );
      expect(rootOccurrence).toMatchObject({
        hash_status: "mismatched",
        limitations: [
          "Declared integrity metadata contradicts observed bytes.",
        ],
        format_metadata: { suffix_crc: declared, computed_crc: computedCrc },
      });
      expect(graph.integrity_contradictions).toEqual([
        expect.objectContaining({
          occurrence_id: rootOccurrence?.occurrence_id,
          logical_path: ".",
          algorithm: "dfu-crc32",
          declared_crc32: declaredHex,
          observed_crc32: computedHex,
          trust: "observed-untrusted",
        }),
      ]);
      expect(graph.limitations).toContainEqual(
        expect.stringMatching(/1.*integrity.*observed-untrusted/iu),
      );
      expect(graph.occurrences.map(({ logical_path }) => logical_path)).toEqual(
        [
          ".",
          "target-0/element-0-0x08000000-0x08000003.bin",
          "target-0/element-1-0x08004000-0x08004001.bin",
          "target-1/element-0-0x1fffc000-0x1fffc001.bin",
        ],
      );
    } finally {
      await callOk(call, "close_binary");
    }
    const refused = await cli.run({
      arguments: ["extract-artifact", path, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "artifact_integrity_mismatch",
      details: { logical_path: ".", algorithm: "dfu-crc32" },
    });
    expect(await readdir(root)).toEqual(["firmware.dfu"]);
  },
);

cliTest(
  "reports nonzero unnamed target name bytes as unknown DfuSe coverage across CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-dfuse-unnamed-");
    const path = join(root, "unnamed.dfu");
    const bytes = Buffer.from(
      dfuseFile({
        targets: [
          {
            alternateSetting: 0,
            elements: [{ address: 0x0800_0000, data: FLASH }],
          },
        ],
      }),
    );
    bytes[22] = 0x58;
    bytes.writeUInt32LE(
      dfuCrc(bytes.subarray(0, bytes.length - 4)),
      bytes.length - 4,
    );
    await writeFile(path, bytes);

    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    const expectedLimitations = [
      "DfuSe inventory lists each target element as one region at its declared address. It does not establish CPU, byte order, memory map, or an entry point; an alternate setting selects a device memory, not an address space REA can interpret.",
      "Nonzero data in an unnamed DfuSe target name field starts at file offset 22.",
    ];
    expect(graph.coverage.status).toBe("unknown");
    expect(graph.limitations).toEqual(expectedLimitations);
    expect(graph.occurrences.map(({ logical_path }) => logical_path)).toEqual([
      ".",
      "target-0/element-0-0x08000000-0x08000003.bin",
    ]);

    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path });
    try {
      const mcp = evidenceResult(
        await call("inspect_artifact", {}),
        artifactInspectionResultSchema,
      ).substeps[0]!.evidence.normalized_result;
      expect(mcp.coverage.status).toBe("unknown");
      expect(mcp.limitations).toEqual(expectedLimitations);
      expect(mcp.occurrences.map(({ logical_path }) => logical_path)).toEqual([
        ".",
        "target-0/element-0-0x08000000-0x08000003.bin",
      ]);
    } finally {
      await callOk(call, "close_binary");
    }
  },
);
