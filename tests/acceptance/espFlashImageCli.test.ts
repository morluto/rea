import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import type { CliResult } from "../support/cli/cliResult.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { ESP32C3_BOOTLOADER_SEGMENTS, espImage } from "../fixtures/espImage.js";
import { espFlashDump } from "../../src/domain/firmware/espFlash.fixture.js";

// distinct-adapter: CLI checks the flash offset and partition table offset options, and refusing an offset without its format. MCP checks retained identity and app summaries.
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
        "--partition-table-offset",
        "0x8000",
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
      partition_table: { flash_address: 0x8000, method: "caller" },
    });
  },
);
