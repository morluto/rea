import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import {
  inventoryArtifact,
  materializeArtifactInventory,
  scanCanonicalArtifactInventory,
} from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { sha256 } from "../../tests/support/sha256.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { gameBoyRom, gbaRom } from "../domain/handheldRom.fixture.js";
import {
  GameBoyRomArtifactReader,
  GbaRomArtifactReader,
} from "./HandheldRomArtifactReader.js";

const write = (bytes: Buffer, name: string): Promise<string> =>
  createTestTempFile("rea-handheld-", name, bytes);

describe("Game Boy ROM reader", () => {
  it("serves the header and the whole image as stored ranges", async () => {
    const rom = gameBoyRom({ romSizeCode: 0x06, cartridgeType: 0x13 });
    expect(rom.length).toBe(2 * 1024 * 1024);
    const result = await readArtifactEntries(
      new GameBoyRomArtifactReader(await write(rom, "game.gb")),
    );
    expect(result.metadata).toMatchObject({
      kind: "game-boy-rom",
      mapper: "mbc3",
      features: ["ram", "battery"],
      declared_rom_bytes: rom.length,
      header_checksum: { status: "match" },
      global_checksum: { status: "match" },
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.entries.map((entry) => entry.formatMetadata)).toEqual([
      { kind: "game-boy-rom-entry", role: "header" },
      { kind: "game-boy-rom-entry", role: "program" },
    ]);
    expect(
      result.contents.get("header.bin")?.equals(rom.subarray(0x100, 0x150)),
    ).toBe(true);
    expect(result.contents.get("program.bin")?.equals(rom)).toBe(true);
  });

  it("classifies by content, ignoring the name", async () => {
    const rom = gameBoyRom();
    expect(classifyArtifactBytesAtPath("rom.bin", rom)).toEqual({
      kind: "container",
      format: "game-boy-rom",
    });
    expect(await parseBinaryTarget(await write(rom, "rom.bin"))).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "game-boy-rom" },
    });
  });

  it.each([
    [0, "japan"],
    [1, "overseas"],
    [2, null],
    [0xff, null],
  ] as const)(
    "reports the destination and coverage for Game Boy code %i",
    async (destinationCode, destination) => {
      const rom = gameBoyRom({ destinationCode });
      const result = await readArtifactEntries(
        new GameBoyRomArtifactReader(await write(rom, "game.gb")),
      );
      expect(result.metadata).toMatchObject({
        destination_code: destinationCode,
        destination,
        header_checksum: { status: "match" },
        global_checksum: { status: "match" },
      });
      expect(result.coverage).toEqual([
        destination === null
          ? {
              status: "unknown",
              limitations: [expect.stringContaining("Destination code")],
            }
          : { status: "complete", limitations: [] },
      ]);
      expect(result.contents.get("program.bin")?.equals(rom)).toBe(true);
    },
  );

  it("carries an unassigned destination through inventory with valid checksums", async () => {
    const rom = gameBoyRom({ destinationCode: 0x80 });
    const graph = await inventoryArtifact(await write(rom, "game.gbc"));
    expect(graph.manifest.root_format).toBe("game-boy-rom");
    expect(graph.manifest.root_sha256).toBe(sha256(rom));
    expect(graph.coverage.status).toBe("unknown");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "game-boy-rom",
      destination_code: 0x80,
      destination: null,
      header_checksum: { status: "match" },
      global_checksum: { status: "match" },
    });
  });

  it.each([
    [0x00, false, "complete"],
    [0x03, true, "complete"],
    [0x01, false, "unknown"],
    [0x80, false, "unknown"],
  ] as const)(
    "reports the Super Game Boy flag and coverage for code %i",
    async (sgbFlag, sgbSupported, status) => {
      const rom = gameBoyRom({ sgbFlag });
      const result = await readArtifactEntries(
        new GameBoyRomArtifactReader(await write(rom, "game.gb")),
      );
      expect(result.metadata).toMatchObject({
        sgb_flag: sgbFlag,
        sgb_supported: sgbSupported,
        header_checksum: { status: "match" },
        global_checksum: { status: "match" },
      });
      expect(result.coverage).toEqual([
        status === "complete"
          ? { status: "complete", limitations: [] }
          : {
              status: "unknown",
              limitations: [expect.stringContaining("SGB flag")],
            },
      ]);
      expect(result.contents.get("program.bin")?.equals(rom)).toBe(true);
    },
  );

  it("reports complete coverage with SGB support withheld for another old licensee", async () => {
    const rom = gameBoyRom({ sgbFlag: 0x03, oldLicensee: 0x01 });
    const result = await readArtifactEntries(
      new GameBoyRomArtifactReader(await write(rom, "game.gb")),
    );
    expect(result.metadata).toMatchObject({
      sgb_flag: 0x03,
      sgb_supported: false,
      old_licensee_code: 0x01,
      header_checksum: { status: "match" },
      global_checksum: { status: "match" },
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.contents.get("program.bin")?.equals(rom)).toBe(true);
  });

  it("inventories a bad global checksum as unknown coverage", async () => {
    const rom = gameBoyRom({ badGlobalChecksum: true });
    const graph = await inventoryArtifact(await write(rom, "game.gbc"));
    expect(graph.manifest.root_format).toBe("game-boy-rom");
    expect(graph.manifest.root_sha256).toBe(sha256(rom));
    expect(graph.coverage.status).toBe("unknown");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "game-boy-rom",
      global_checksum: { status: "mismatch" },
    });
  });

  it("hands a header cut after the logo to the reader and reports it truncated", async () => {
    const rom = gameBoyRom().subarray(0, 0x140);
    expect(classifyArtifactBytesAtPath("rom.bin", rom)).toEqual({
      kind: "container",
      format: "game-boy-rom",
    });
    const path = await write(rom, "short.gb");
    await expect(
      readArtifactEntries(new GameBoyRomArtifactReader(path)),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "game-boy-rom",
        offset: 0x140,
        extent: { availableBytes: 0x140, requiredBytes: 0x150 },
      },
    });
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "game-boy-rom" },
    });
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "game-boy-rom",
        offset: 0x140,
      },
    });
  });

  it("charges both members against artifact_limits.expanded_bytes", async () => {
    const rom = gameBoyRom();
    const reader = closedAfterTest(
      new GameBoyRomArtifactReader(await write(rom, "game.gb"), undefined, 16),
    );
    await expect(async () => {
      for await (const entry of reader.entries()) void entry;
    }).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 16,
        required_value: 0x50 + rom.length,
      },
    });
  });
});

describe("Game Boy Advance ROM reader", () => {
  it.each([
    ["logo", false, 0xa0],
    ["entry with a damaged logo", true, 0xb3],
  ] as const)(
    "reports a GBA header cut after the %s as truncated",
    async (_evidence, breakLogo, available) => {
      const rom = gbaRom({ breakLogo }).subarray(0, available);
      expect(classifyArtifactBytesAtPath("rom.bin", rom)).toEqual({
        kind: "container",
        format: "gba-rom",
      });
      const path = await write(rom, "short.gba");
      await expect(
        readArtifactEntries(new GbaRomArtifactReader(path)),
      ).rejects.toMatchObject({
        reason: "truncated",
        parseFailure: {
          kind: "truncated",
          format: "gba-rom",
          offset: available,
          extent: { availableBytes: available, requiredBytes: 0xc0 },
        },
      });
      expect(await parseBinaryTarget(path)).toMatchObject({
        ok: true,
        value: { kind: "archive", format: "gba-rom" },
      });
      await expect(inventoryArtifact(path)).rejects.toMatchObject({
        reason: "truncated",
        parseFailure: {
          kind: "truncated",
          format: "gba-rom",
          offset: available,
          extent: { availableBytes: available, requiredBytes: 0xc0 },
        },
      });
    },
  );

  it("serves the header and the whole image as stored ranges", async () => {
    const rom = gbaRom();
    const result = await readArtifactEntries(
      new GbaRomArtifactReader(await write(rom, "game.gba")),
    );
    expect(result.metadata).toMatchObject({
      kind: "gba-rom",
      entry: { target_offset: 0xc0 },
      nintendo_logo: "match",
      game_code: "AREE",
      complement_check: { status: "match" },
      multiboot_layout: "possible",
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(
      result.contents.get("header.bin")?.equals(rom.subarray(0, 0xc0)),
    ).toBe(true);
    expect(result.contents.get("program.bin")?.equals(rom)).toBe(true);
  });

  it.each([0x1000, 0x1002])(
    "reports missing cartridge entry instruction bytes in a %i-byte ROM",
    async (length) => {
      const rom = gbaRom({ length, entryWord: 0xea00_03fe });
      const result = await readArtifactEntries(
        new GbaRomArtifactReader(await write(rom, "short-entry.gba")),
      );
      expect(result.metadata).toMatchObject({
        kind: "gba-rom",
        entry: { instruction: 0xea00_03fe, target_offset: 0x1000 },
      });
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            expect.stringContaining(
              "The cartridge entry branch targets offset 0x1000, but its 4-byte instruction is not fully present",
            ),
          ],
        },
      ]);
      expect(result.contents.get("program.bin")?.equals(rom)).toBe(true);
    },
  );

  it("reports missing multiboot entry instruction bytes as unknown coverage", async () => {
    const rom = gbaRom({ ramEntryWord: 0xea00_03ce });
    const result = await readArtifactEntries(
      new GbaRomArtifactReader(await write(rom, "short-multiboot.gba")),
    );
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          expect.stringContaining(
            "The multiboot RAM entry branch targets offset 0x1000, but its 4-byte instruction is not fully present",
          ),
        ],
      },
    ]);
    expect(result.contents.get("program.bin")?.equals(rom)).toBe(true);
  });

  it("classifies by content and extracts program.bin byte-identical", async () => {
    const rom = gbaRom({ badComplement: true });
    expect(classifyArtifactBytesAtPath("rom.bin", rom)).toEqual({
      kind: "container",
      format: "gba-rom",
    });
    const path = await write(rom, "game.gba");
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage.status).toBe("unknown");
    const selected = snapshot.occurrences
      .filter((row) => row.logical_path === "program.bin")
      .map((row) => row.occurrence_id);
    const output = join(await createTestTempDirectory("rea-gba-out-"), "out");
    await materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "gba-rom",
        outputRoot: output,
        occurrenceIds: selected,
        environment: process.env,
        integrityPolicy: "fail",
      },
      path,
      snapshot,
    );
    expect((await readFile(join(output, "program.bin"))).equals(rom)).toBe(
      true,
    );
  });
});
