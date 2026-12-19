import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  ESP32C3_APP_SEGMENTS,
  ESP32C3_BOOTLOADER_SEGMENTS,
  appDescriptor,
  esp8266Image,
  espChecksum,
  espImage,
  signedEspImage,
} from "../fixtures/espImage.js";
import { ESP8266_REFUSAL } from "../../src/domain/firmware/espImage.js";
import type { ArtifactInventoryResult } from "../../src/domain/artifactGraph.js";
import { ESP_IMAGE_LIMITATIONS } from "../../src/domain/firmware/espImageFacts.js";
import {
  inspectInventorySummary,
  inspectRetainedOccurrences,
} from "../fixtures/artifactInventoryMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { callOk, evidenceResult } from "../support/mcp/toolResult.js";
import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";

const assertAppFacts = (graph: ArtifactInventoryResult, bytes: Buffer) => {
  const digest = createHash("sha256")
    .update(bytes.subarray(0, 464))
    .digest("hex");
  expect(
    graph.occurrences.find((row) => row.logical_path === ".")?.format_metadata,
  ).toEqual({
    kind: "esp-image",
    header: {
      segment_count: 4,
      spi_mode: 2,
      spi_speed: 0,
      spi_size: 2,
      entry_addr: 0x4038_0000,
      wp_pin: 0xee,
      spi_pin_drv: "000000",
      chip_id: 5,
      min_chip_rev: 0,
      min_chip_rev_full: 0,
      max_chip_rev_full: 199,
      reserved: "00000000",
      hash_appended: true,
    },
    chip: { target: "esp32c3", isa: "riscv", source: "ESP-IDF v6.1" },
    checksum: {
      offset: 463,
      stored: espChecksum(ESP32C3_APP_SEGMENTS),
      computed: espChecksum(ESP32C3_APP_SEGMENTS),
      status: "valid",
    },
    appended_sha256: {
      offset: 464,
      stored: digest,
      computed: digest,
      status: "valid",
    },
    image_end: 496,
    signature_sector_offset: null,
    flash_dump: null,
    undescribed_trailing: [],
    descriptor: {
      kind: "app",
      offset: 32,
      observed_length: 256,
      secure_version: 0,
      version: "1.2.3",
      project_name: "rea_esp_fixture",
      time: "12:34:56",
      date: "Oct 27 2026",
      idf_ver: "v6.1",
      app_elf_sha256: "ab".repeat(32),
      min_efuse_blk_rev_full: 0,
      max_efuse_blk_rev_full: 199,
      mmu_page_size: 16,
      spi_flash_mode: 2,
    },
  });
  const segments = graph.occurrences.filter((row) => row.logical_path !== ".");
  expect(
    segments.map((row) => {
      const meta = row.format_metadata;
      if (meta?.kind !== "esp-image-segment")
        throw new Error("Expected ESP segment metadata");
      return [
        meta.index,
        meta.load_addr,
        meta.data_len,
        meta.header_offset,
        row.source_location?.offset,
        row.source_location?.length,
        meta.classification,
      ];
    }),
  ).toEqual([
    [0, 0x3c00_0020, 288, 24, 32, 288, "mapped"],
    [1, 0x3fc8_8000, 16, 320, 328, 16, "loaded"],
    [2, 0x4038_0000, 32, 344, 352, 32, "loaded"],
    [3, 0x4200_0020, 64, 384, 392, 64, "mapped"],
  ]);
  expect(graph.limitations).toEqual([ESP_IMAGE_LIMITATIONS.inventoryScope]);
};

const cases = [
  {
    role: "app",
    bytes: espImage({ segments: ESP32C3_APP_SEGMENTS }),
    segments: [
      "segment-00.bin",
      "segment-01.bin",
      "segment-02.bin",
      "segment-03.bin",
    ],
  },
  {
    role: "bootloader",
    bytes: espImage({ segments: ESP32C3_BOOTLOADER_SEGMENTS }),
    segments: ["segment-00.bin", "segment-01.bin"],
  },
] as const;

cliTest.for(cases)(
  "inventories and extracts an ESP $role image through the compiled CLI",
  async ({ role, bytes, segments }, { cli }) => {
    const directory = await createTestTempDirectory("rea-esp-cli-");
    const source = join(directory, `${role}.bin`);
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { inspection, graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("esp-image");
    expect(graph.coverage.status).toBe("complete");
    if (role === "app") assertAppFacts(graph, bytes);
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "esp-image",
      descriptor: { kind: role },
      checksum: { status: "valid" },
    });
    expect(
      graph.occurrences
        .filter((row) => row.logical_path !== ".")
        .map((row) => row.logical_path),
    ).toEqual(segments);
    if (role === "app") {
      expect(inspection.next_probes).toMatchObject([
        {
          operation: "inspect_artifact",
          authority: "artifact-bytes",
          rationale: expect.stringMatching(/ELF.*path.*app_elf_sha256/u),
        },
      ]);
    } else expect(inspection.next_probes).toEqual([]);
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    const result = readTemporaryArtifactExtraction(extracted);
    expect(result.containment_verified).toBe(true);
    const first = graph.occurrences.find(
      (row) => row.logical_path === segments[0],
    )?.source_location;
    if (first === null || first === undefined)
      throw new Error("Missing segment location");
    expect(
      Buffer.compare(
        await readFile(join(result.output_root, segments[0])),
        bytes.subarray(first.offset, first.offset + first.length),
      ),
    ).toBe(0);
  },
);

cliTest(
  "skips the build comparison for incomplete or empty ESP identifiers",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-esp-elf-");
    const data = appDescriptor({ elfSha256: "00".repeat(32) });
    const image = espImage({ segments: [{ address: 0x3c00_0020, data }] });
    for (const bytes of [image.subarray(0, 32 + 175), image]) {
      const path = join(directory, "app.bin");
      await writeFile(path, bytes);
      const { inspection } = readArtifactInspection(
        await cli.run({ arguments: ["inspect-artifact", path, "--json"] }),
      );
      expect(inspection.next_probes).toEqual([]);
    }
  },
);

cliTest(
  "reads an ESP8266 image through the CLI only when the caller names the chip",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-esp8266-cli-");
    const source = join(directory, "esp8266.bin");
    const bytes = esp8266Image();
    await writeFile(source, bytes);
    const refused = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain(ESP8266_REFUSAL);
    const inspected = await cli.run({
      arguments: [
        "inspect-artifact",
        source,
        "--target-format",
        "esp8266-image",
        "--json",
      ],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("esp8266-image");
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({ kind: "esp8266-image", checksum: { status: "valid" } });
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        source,
        "--target-format",
        "esp8266-image",
        "--json",
      ],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    const result = readTemporaryArtifactExtraction(extracted);
    expect(
      Buffer.compare(
        await readFile(join(result.output_root, "segment-01.bin")),
        bytes.subarray(56, 72),
      ),
    ).toBe(0);
  },
);

cliTest(
  "exposes ESP image facts and segment extraction through packaged MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-esp-mcp-");
    const path = join(root, "firmware.bin");
    const image = signedEspImage(espImage({ segments: ESP32C3_APP_SEGMENTS }), [
      "ecdsa-p256",
    ]);
    await writeFile(path, image);
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "session,artifact,application",
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
      REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
    });
    let outputRoot: string | undefined;
    try {
      const opened = await call("open_binary", { path });
      expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
      const summary = await inspectInventorySummary(call);
      expect(summary.summary.root_format_metadata).toMatchObject({
        kind: "esp-image",
        chip: { target: "esp32c3", isa: "riscv", source: "ESP-IDF v6.1" },
        checksum: { status: "valid" },
        appended_sha256: { status: "valid" },
        undescribed_trailing: [],
        signature_sector_offset: 4096,
        descriptor: { kind: "app", project_name: "rea_esp_fixture" },
      });
      expect(summary.summary.inspection?.unexplored_branches).toMatchObject([
        { detail: "This inspection covered only the selected input." },
      ]);
      const mcpEspRoot = summary.summary.root_format_metadata;
      const view = await inspectRetainedOccurrences(
        call,
        summary.parent_evidence_id,
        {
          logical_paths: ["segment-03.bin", "signature-block-0.bin"],
          fields: ["logical_path", "format_metadata", "source_location"],
        },
      );
      expect(view).toMatchObject({
        kind: "inventory",
        items: expect.arrayContaining([
          expect.objectContaining({
            logical_path: "segment-03.bin",
            format_metadata: expect.objectContaining({
              classification: "mapped",
            }),
          }),
          expect.objectContaining({
            logical_path: "signature-block-0.bin",
            format_metadata: expect.objectContaining({
              scheme: "ecdsa",
              signature_status: "unverified",
            }),
          }),
        ]),
      });
      const extracted = await call("extract_artifact", {});
      const result = evidenceResult(extracted, artifactExtractionResultSchema);
      outputRoot = result.output_root;
      expect(
        Buffer.compare(
          await readFile(join(result.output_root, "segment-03.bin")),
          image.subarray(392, 456),
        ),
      ).toBe(0);
      await call("close_binary", {});
      await rm(outputRoot, { recursive: true, force: true });
      outputRoot = undefined;
      const esp8266 = esp8266Image();
      await writeFile(path, esp8266);
      const refused = await call("open_binary", { path });
      expect(JSON.stringify(parseMcpToolError(refused))).toContain(
        ESP8266_REFUSAL,
      );
      const named = await call("open_binary", {
        path,
        format: "esp8266-image",
      });
      expect(named.isError, JSON.stringify(named)).not.toBe(true);
      const mcpEsp8266Root = (await inspectInventorySummary(call)).summary
        .root_format_metadata;
      expect(mcpEsp8266Root).toMatchObject({
        kind: "esp8266-image",
        header: { segment_count: 2 },
        checksum: { status: "valid" },
        undescribed_trailing: [],
      });
      const segments = await call("extract_artifact", {});
      const written = evidenceResult(segments, artifactExtractionResultSchema);
      outputRoot = written.output_root;
      expect(
        Buffer.compare(
          await readFile(join(written.output_root, "segment-00.bin")),
          esp8266.subarray(16, 48),
        ),
      ).toBe(0);
      await call("close_binary", {});

      const cliRun = await cli.run({
        arguments: [
          "inspect-artifact",
          path,
          "--target-format",
          "esp8266-image",
          "--json",
        ],
      });
      const { graph } = readArtifactInspection(cliRun);
      const cliRoot = graph.occurrences.find(
        (row) => row.logical_path === ".",
      )?.format_metadata;
      expect(cliRoot).toEqual(mcpEsp8266Root);

      await writeFile(path, image);
      const cliEspRun = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      const { graph: cliEspGraph, inspection } =
        readArtifactInspection(cliEspRun);
      expect(
        summary.summary.inspection?.unexplored_branches.map(
          (branch) => branch.next_probe,
        ),
      ).toEqual(inspection.next_probes);
      expect(
        cliEspGraph.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      ).toEqual(mcpEspRoot);
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
    }
  },
);

cliTest(
  "keeps both sources when ESP segments declare overlapping addresses",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-esp-overlap-");
    const path = join(root, "app.bin");
    const segments = [
      { address: 0x3ffb_0200, data: Buffer.alloc(12, 7) },
      { address: 0x3ffb_0208, data: Buffer.alloc(8, 8) },
    ];
    await writeFile(path, espImage({ chipId: 0, segments }));
    const { graph } = readArtifactInspection(
      await cli.run({ arguments: ["inspect-artifact", path, "--json"] }),
    );
    const overlap = ESP_IMAGE_LIMITATIONS.addressOverlap(0, 1, 0x3ffb_0208);
    expect(graph.limitations).toContainEqual(overlap);
    expect(graph.coverage.status).toBe("complete");
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "session,artifact,application",
      TMPDIR: root,
      TMP: root,
      TEMP: root,
    });
    await callOk(call, "open_binary", { path });
    try {
      const summary = await inspectInventorySummary(call);
      expect(summary.limitations).toContain(overlap);
      const result = evidenceResult(
        await callOk(call, "extract_artifact"),
        artifactExtractionResultSchema,
      );
      expect(result.limitations).toContainEqual(overlap);
      for (const [index, segment] of segments.entries()) {
        const file = join(result.output_root, `segment-0${String(index)}.bin`);
        expect((await readFile(file)).equals(segment.data)).toBe(true);
      }
    } finally {
      await callOk(call, "close_binary");
    }
  },
);
