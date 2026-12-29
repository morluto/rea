import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { capturedImageExtent } from "../../src/artifacts/EspFlashImageArtifactReader.js";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import type { CliResult } from "../support/cli/cliResult.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { callOk } from "../support/mcp/toolResult.js";
import {
  ESP32C3_APP_SEGMENTS,
  ESP32C3_BOOTLOADER_SEGMENTS,
  espImage,
} from "../fixtures/espImage.js";
import {
  espFlashDump,
  otaData,
  otaRecord,
  partitionTable,
} from "../../src/domain/firmware/espFlash.fixture.js";
// distinct-adapter: CLI checks whole-flash dump inventory and extraction, caller-selected flash offsets, unknown coverage and missing partition tails. MCP checks populated vs erased app-slot summaries and retained evidence.

const rootMetadata = (response: CliResult) => {
  const parsed = readArtifactInspection(response);
  return {
    ...parsed,
    root: parsed.graph.occurrences.find(
      ({ logical_path }) => logical_path === ".",
    )?.format_metadata,
  };
};

cliTest(
  "inventories and extracts a whole-flash dump through the compiled CLI",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-esp-flash-cli-");
    const source = join(directory, "flash.bin");
    const app = espImage({ segments: ESP32C3_APP_SEGMENTS });
    const dump = espFlashDump({
      bootloader: {
        at: 0,
        bytes: espImage({ segments: ESP32C3_BOOTLOADER_SEGMENTS }),
      },
      parts: [
        { at: 0x9000, bytes: Buffer.alloc(4096) },
        { at: 0xd000, bytes: otaData(otaRecord({ seq: 2 })) },
        { at: 0x2_0000, bytes: app },
        { at: 0x3_0000, bytes: app },
      ],
    });
    await writeFile(source, dump);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph, root, inspection } = rootMetadata(inspected);
    expect(inspection.next_probes.map((probe) => probe.operation)).toEqual([
      "inspect_esp_nvs",
      "inspect_artifact",
      "open_binary",
    ]);
    expect(inspection.next_probes.at(-1)).toMatchObject({
      authority: "native-analysis-provider",
      rationale: expect.stringMatching(
        /occurrence_id.*logical_path.*esp32c3.*esp32c6.*esp32h2.*esp-app-program/u,
      ),
    });
    expect(graph.manifest.root_format).toBe("esp-flash-image");
    expect(root).toMatchObject({
      kind: "esp-flash-image",
      chip: { target: "esp32c3" },
      partition_table: { method: "default", md5: { status: "valid" } },
      boot_selection: {
        basis: "otadata",
        slot: 1,
        partition_index: 5,
        running_partition: "unknown",
      },
    });
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    const result = readTemporaryArtifactExtraction(extracted);
    expect(
      Buffer.compare(
        await readFile(join(result.output_root, "partitions/ota_1.bin")),
        dump.subarray(0x3_0000, 0x4_0000),
      ),
    ).toBe(0);
  },
);

cliTest(
  "reads a dump from a caller-selected flash offset and refuses unpaired inputs",
  async ({ cli }) => {
    const directory = await createTestTempDirectory(
      "rea-esp-flash-cli-origin-",
    );
    const source = join(directory, "from-0x1000.bin");
    const esp32 = espImage({
      segments: ESP32C3_BOOTLOADER_SEGMENTS,
      chipId: 0x0000,
    });
    await writeFile(
      source,
      espFlashDump({
        bootloader: { at: 0x1000, bytes: esp32 },
        parts: [{ at: 0x9000, bytes: Buffer.alloc(4096) }],
      }).subarray(0x1000),
    );
    const unpaired = await cli.run({
      arguments: [
        "inspect-artifact",
        source,
        "--flash-offset",
        "0x1000",
        "--json",
      ],
    });
    expect(unpaired.exitCode).not.toBe(0);
    expect(unpaired.stdout + unpaired.stderr).toMatch(
      /flash_offset.*only with format=esp-flash-image/iu,
    );
    const automatic = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const guessed = rootMetadata(automatic);
    expect(guessed.graph.manifest.root_format).toBe("esp-image");
    expect(guessed.root).toMatchObject({
      flash_dump: { flash_offset: 0x1000, table_file_offset: 0x7000 },
    });
    const { inspection } = guessed;
    expect(inspection.next_probes).toEqual([
      expect.objectContaining({
        operation: "open_binary",
        authority: "artifact-bytes",
        rationale: expect.stringMatching(
          /esp-flash-image.*flash_offset 0x1000.*0x7000/iu,
        ),
      }),
    ]);
    expect(guessed.graph.limitations).toContainEqual(
      expect.stringMatching(
        /flash dump.*0x1000.*0x7000.*0x8000.*esp-flash-image.*0x1000/iu,
      ),
    );
    const inspected = await cli.run({
      arguments: [
        "inspect-artifact",
        source,
        "--target-format",
        "esp-flash-image",
        "--flash-offset",
        "0x1000",
        "--json",
      ],
    });
    const reopened = rootMetadata(inspected);
    expect(reopened.inspection.next_probes).toMatchObject([
      { operation: "inspect_esp_nvs" },
    ]);
    expect(reopened.root).toMatchObject({
      flash_offset: { value: 0x1000, source: "caller" },
      chip: { target: "esp32" },
      bootloader: { flash_address: 0x1000 },
    });
  },
);

cliTest(
  "reports unknown coverage through the CLI when the partition table precedes the located bootloader",
  async ({ cli }) => {
    const directory = await createTestTempDirectory(
      "rea-esp-flash-cli-omitted-boot-",
    );
    const source = join(directory, "table-before-boot.bin");
    const esp32 = espImage({
      segments: ESP32C3_BOOTLOADER_SEGMENTS,
      chipId: 0x0000,
    });
    await writeFile(
      source,
      espFlashDump({
        size: 0x1_0000,
        bootloader: { at: 0x1000, bytes: esp32 },
        tableAt: 0x0,
        table: partitionTable([
          {
            label: "data",
            type: 0x01,
            subtype: 0x82,
            offset: 0x1000,
            size: 0x3000,
          },
        ]),
      }),
    );
    const inspected = await cli.run({
      arguments: [
        "inspect-artifact",
        source,
        "--target-format",
        "esp-flash-image",
        "--partition-table-offset",
        "0x0",
        "--json",
      ],
    });
    const { graph, root } = rootMetadata(inspected);
    expect(graph.coverage).toEqual({
      scope: "container-entries",
      status: "unknown",
    });
    expect(graph.occurrences.map(({ logical_path }) => logical_path)).toEqual([
      ".",
      "partition-table.bin",
      "partitions/data.bin",
    ]);
    expect(root).toMatchObject({
      chip: { target: "esp32" },
      bootloader: null,
      partition_table: { flash_address: 0x0, method: "caller" },
      undescribed: [],
    });
    expect(graph.limitations).toContain(
      "The partition table at 0x0 does not follow the bootloader at 0x1000; the bootloader region is not described.",
    );
  },
);

cliTest(
  "distinguishes a missing partition tail from a short ESP image digest",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-esp-image-end-");
    const path = join(directory, "download.bin");
    const app = espImage({ segments: ESP32C3_APP_SEGMENTS });
    const plain = espImage({
      segments: ESP32C3_APP_SEGMENTS,
      hashAppended: false,
    });
    const slot = "partitions/factory.bin";
    for (const [image, held, digest] of [
      [app, app.length - 1, "unavailable"],
      [app, app.length, "valid"],
      [plain, plain.length + 8, "not-appended"],
      [app, 0x1_0000, "valid"],
    ] as const) {
      const dump = espFlashDump({
        bootloader: {
          at: 0,
          bytes: espImage({ segments: ESP32C3_BOOTLOADER_SEGMENTS }),
        },
        parts: [{ at: 0x1_0000, bytes: image }],
      });
      await writeFile(path, dump.subarray(0, 0x1_0000 + held));
      const { inspection, root, graph } = rootMetadata(
        await cli.run({ arguments: ["inspect-artifact", path, "--json"] }),
      );
      expect(root).toMatchObject({
        kind: "esp-flash-image",
        apps: expect.arrayContaining([
          expect.objectContaining({
            path: slot,
            facts: expect.objectContaining({
              status: "esp-image",
              image: expect.objectContaining({
                image_end: held < image.length ? null : image.length,
                appended_sha256: expect.objectContaining({ status: digest }),
              }),
            }),
          }),
        ]),
      });
      expect(
        graph.occurrences.find((row) => row.logical_path === slot)
          ?.source_location,
      ).toMatchObject({ offset: 0x1_0000, length: held });
      const missing = 0x1_0000 - held;
      const note = capturedImageExtent(
        slot,
        image.length,
        missing,
        digest === "not-appended"
          ? "checksum"
          : "checksum and appended SHA-256",
      );
      expect(inspection.limitations.includes(note)).toBe(
        held >= image.length && missing > 0,
      );
    }
  },
);

cliTest(
  "retains omitted-detail ESP flash image facts when they exceed the CLI budget",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-esp-flash-budget-");
    const source = join(directory, "flash.bin");
    const app = espImage({ segments: ESP32C3_APP_SEGMENTS });
    await writeFile(
      source,
      espFlashDump({
        bootloader: {
          at: 0,
          bytes: espImage({ segments: ESP32C3_BOOTLOADER_SEGMENTS }),
        },
        parts: [{ at: 0x2_0000, bytes: app }],
      }),
    );
    const budgeted = await cli.run({
      delivery: "budgeted",
      environment: { REA_AGENT_RESULT_BUDGET_BYTES: "16384" },
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(budgeted.exitCode, budgeted.stderr).toBe(0);
    const reply = budgeted.json as Record<string, unknown>;
    expect(reply).not.toHaveProperty("normalized_result");
    expect(reply).toMatchObject({
      summary: { operation: "inspect_analysis_view" },
      delivery: {
        kind: "agent-budget-summary",
        retained: "cache-file",
        budget_bytes: 16384,
        next: { operation: "inspect_analysis_view" },
      },
    });
    const complete = await cli.run({
      delivery: "budgeted",
      environment: { REA_AGENT_RESULT_BUDGET_BYTES: "4096" },
      arguments: ["inspect-artifact", source, "--detail", "complete", "--json"],
    });
    expect(readArtifactInspection(complete).graph.manifest.root_format).toBe(
      "esp-flash-image",
    );
  },
);

cliTest.skipIf(process.platform === "win32")(
  "names the program format when an engine is asked to read an ESP flash container",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-esp-program-route-");
    const path = join(directory, "flash.bin");
    await writeFile(
      path,
      espFlashDump({
        bootloader: {
          at: 0,
          bytes: espImage({ segments: ESP32C3_BOOTLOADER_SEGMENTS }),
        },
        parts: [
          { at: 0x1_0000, bytes: espImage({ segments: ESP32C3_APP_SEGMENTS }) },
        ],
      }),
    );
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
            /--provider ghidra, --target-format "esp-app-program".*--occurrence-id.*--chip.*inspect-artifact.*path/u,
          ),
        },
        details: { selection_reason: "target_unsupported" },
      });
    }
    const call = await cli.sharedMcpCall!();
    const refusal = {
      error: {
        code: "capability_unavailable",
        retry_class: "change_first",
        remediation: {
          action: expect.stringMatching(
            /provider_id "ghidra", format "esp-app-program".*occurrence_id.*chip.*inspect_artifact.*path/u,
          ) as unknown,
        },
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
