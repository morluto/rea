import { observedFileInventoryEvidence } from "../../tests/fixtures/artifactComparisonInventory.js";
import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  inventoryArtifact,
  materializeArtifactInventory,
  scanCanonicalArtifactInventory,
} from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { compareArtifacts } from "../domain/artifactComparison.js";
import { artifactInventoryResultSchema } from "../domain/artifactGraph.js";
import {
  NDS_FIXTURE,
  NDS_FIXTURE_FILES,
  ndsBannerFixture,
  ndsRomFixture,
  ndsRomWithBanner,
  resealNdsHeader,
} from "../domain/ndsRom.fixture.js";
import { NdsRomArtifactReader } from "./NdsRomArtifactReader.js";

const write = (bytes: Buffer, name = "game.nds"): Promise<string> =>
  createTestTempFile("rea-nds-", name, bytes);

const read = async (bytes: Buffer) => {
  const reader = new NdsRomArtifactReader(await write(bytes));
  return readArtifactEntries(reader);
};

describe("Nintendo DS ROM reader", () => {
  it("lists CPU binaries, overlays and filesystem files with their bytes", async () => {
    const result = await read(ndsRomFixture());
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.metadata).toMatchObject({
      kind: "nds",
      game_code: "REAE",
      file_count: 3,
      directory_count: 2,
      arm9_overlay_count: 1,
    });
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "arm9.bin",
      "arm7.bin",
      "overlays/arm9/overlay_0000.bin",
      "data/readme.txt",
      "data/data/a.bin",
    ]);
    expect(result.entries[0]?.formatMetadata).toEqual({
      kind: "nds-entry",
      role: "arm9",
      file_id: null,
      ram_address: 0x0200_0000,
      entry_address: 0x0200_0800,
      overlay: null,
    });
    expect(
      result.contents.get("arm9.bin")?.equals(Buffer.alloc(0x100, 0x99)),
    ).toBe(true);
    expect(
      result.contents.get("data/readme.txt")?.equals(NDS_FIXTURE_FILES.readme),
    ).toBe(true);
    expect(
      result.contents
        .get("overlays/arm9/overlay_0000.bin")
        ?.equals(NDS_FIXTURE_FILES.overlay),
    ).toBe(true);
  });

  it.each([1, 2, 3, 0x103] as const)(
    "lists a declared version %s banner with its bytes",
    async (version) => {
      const result = await read(ndsRomWithBanner(version));
      expect(result.coverage).toEqual([
        { status: "complete", limitations: [] },
      ]);
      expect(result.entries.map((entry) => entry.path)).toEqual([
        "arm9.bin",
        "arm7.bin",
        "banner.bin",
        "overlays/arm9/overlay_0000.bin",
        "data/readme.txt",
        "data/data/a.bin",
      ]);
      const banner = result.entries[2];
      expect(banner?.formatMetadata).toEqual({
        kind: "nds-entry",
        role: "banner",
        file_id: null,
        ram_address: null,
        entry_address: null,
        overlay: null,
      });
      expect(
        result.contents.get("banner.bin")?.equals(ndsBannerFixture(version)),
      ).toBe(true);
    },
  );

  it("reports a banner offset past the file as unknown coverage", async () => {
    const rom = ndsRomFixture();
    rom.writeUInt32LE(rom.length + 0x10000, 0x68);
    const result = await read(resealNdsHeader(rom));
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `DS banner at ${String(rom.length + 0x10000)} starts past the ${String(rom.length)}-byte file; it is not listed.`,
        ],
      },
    ]);
    expect(result.entries.map((entry) => entry.path)).not.toContain(
      "banner.bin",
    );
  });

  it("reports a truncated banner as unknown coverage", async () => {
    const rom = ndsRomWithBanner(1).subarray(0, ndsRomFixture().length + 0x400);
    const result = await read(Buffer.from(rom));
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `DS banner at ${String(ndsRomFixture().length)} (2112 bytes) ends past the ${String(rom.length)}-byte file; it is not listed.`,
        ],
      },
    ]);
    expect(result.entries.map((entry) => entry.path)).not.toContain(
      "banner.bin",
    );
  });

  it("reports an unknown banner version as unknown coverage", async () => {
    const rom = ndsRomWithBanner(1);
    rom.writeUInt16LE(7, ndsRomFixture().length);
    const result = await read(rom);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `DS banner at ${String(ndsRomFixture().length)} has version 0x0007, which is not 1, 2, 3 or 0x0103; its size is unknown and it is not listed.`,
        ],
      },
    ]);
    expect(result.entries.map((entry) => entry.path)).not.toContain(
      "banner.bin",
    );
  });

  it.each([
    { version: 1, changedAt: 0x100, checksumOffset: "0x0002" },
    { version: 2, changedAt: 0x840, checksumOffset: "0x0004" },
    { version: 3, changedAt: 0x940, checksumOffset: "0x0006" },
    { version: 0x103, changedAt: 0x1240, checksumOffset: "0x0008" },
  ] as const)(
    "reports a banner CRC mismatch at $checksumOffset and keeps the member",
    async ({ version, changedAt, checksumOffset }) => {
      const rom = ndsRomWithBanner(version);
      const at = ndsRomFixture().length + changedAt;
      rom[at] = rom[at]! ^ 0xff;
      const result = await read(rom);
      expect(result.coverage[0]).toEqual({
        status: "unknown",
        limitations: [
          expect.stringContaining(
            `DS banner CRC at banner offset ${checksumOffset} does not match`,
          ),
        ],
      });
      expect(result.entries.map((entry) => entry.path)).toContain("banner.bin");
    },
  );

  it.each([
    { unit: "DSi-enhanced", unitCode: 2, arm9i: 0x4000, arm7i: 0x7fff_0000 },
    { unit: "DSi", unitCode: 3, arm9i: 0x7fff_0000, arm7i: 0x4000 },
  ])(
    "reports the ARM9i and ARM7i binaries of a $unit ROM as unknown coverage",
    async ({ unitCode, arm9i, arm7i }) => {
      const rom = ndsRomFixture();
      rom[0x12] = unitCode;
      rom.writeUInt32LE(arm9i, 0x1c0);
      rom.writeUInt32LE(0x100, 0x1cc);
      rom.writeUInt32LE(arm7i, 0x1d0);
      rom.writeUInt32LE(0x80, 0x1dc);
      const result = await read(resealNdsHeader(rom));
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            `DS header declares a DSi ARM9i binary at ${String(arm9i)} (256 bytes); it is not listed.`,
            `DS header declares a DSi ARM7i binary at ${String(arm7i)} (128 bytes); it is not listed.`,
          ],
        },
      ]);
      expect(result.entries.map((entry) => entry.path)).toEqual([
        "arm9.bin",
        "arm7.bin",
        "overlays/arm9/overlay_0000.bin",
        "data/readme.txt",
        "data/data/a.bin",
      ]);
    },
  );

  it.each([
    { name: "a DSi ROM with empty DSi binaries", unitCode: 3, size: 0 },
    { name: "a DS ROM with bytes in the DSi fields", unitCode: 0, size: 0x100 },
  ])("keeps $name complete", async ({ unitCode, size }) => {
    const rom = ndsRomFixture();
    rom[0x12] = unitCode;
    for (const at of [0x1c0, 0x1d0]) {
      rom.writeUInt32LE(0x4000, at);
      rom.writeUInt32LE(size, at + 12);
    }
    const result = await read(resealNdsHeader(rom));
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("reports a payload appended past the cartridge capacity as unknown coverage", async () => {
    const base = ndsRomFixture();
    const capacity = 128 * 1024;
    const payload = Buffer.from("REA-APPENDED-PAYLOAD", "latin1");
    const rom = Buffer.concat([
      base,
      Buffer.alloc(capacity - base.length, 0xff),
      payload,
    ]);
    const result = await read(rom);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `${String(payload.length)} byte(s) after the declared ${String(capacity)}-byte cartridge capacity, starting at offset ${String(capacity)}, were not exposed as entries.`,
        ],
      },
    ]);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "arm9.bin",
      "arm7.bin",
      "overlays/arm9/overlay_0000.bin",
      "data/readme.txt",
      "data/data/a.bin",
    ]);
    expect(
      result.contents.get("data/readme.txt")?.equals(NDS_FIXTURE_FILES.readme),
    ).toBe(true);
  });

  it("reports nonzero bytes in the cartridge unreadable area as unknown coverage", async () => {
    const rom = ndsRomFixture();
    rom.write("HIDDEN", 0x1000, "latin1");
    const result = await read(rom);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "6 nonzero byte(s) in the DS cartridge unreadable area, the first at offset 4096, were not exposed as entries.",
        ],
      },
    ]);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "arm9.bin",
      "arm7.bin",
      "overlays/arm9/overlay_0000.bin",
      "data/readme.txt",
      "data/data/a.bin",
    ]);
  });

  it("keeps an untrimmed dump padded to the cartridge capacity complete", async () => {
    const base = ndsRomFixture();
    const rom = Buffer.concat([
      base,
      Buffer.alloc(128 * 1024 - base.length, 0xff),
    ]);
    const result = await read(rom);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("keeps the reached files when an FNT directory declares itself as its parent", async () => {
    const rom = ndsRomFixture();
    rom.writeUInt16LE(0xf001, NDS_FIXTURE.fnt + 8 + 6);
    const result = await read(rom);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "DS FNT directory 61441 declares parent 61441 but was reached from directory 61440.",
        ],
      },
    ]);
    expect(result.contents.get("data/data/a.bin")).toEqual(
      NDS_FIXTURE_FILES.asset,
    );
    expect(result.contents.get("data/readme.txt")).toEqual(
      NDS_FIXTURE_FILES.readme,
    );
  });

  it("reports incomplete name coverage when a declared directory is unreachable", async () => {
    const rom = ndsRomFixture();
    const root = NDS_FIXTURE.fnt + rom.readUInt32LE(NDS_FIXTURE.fnt);
    rom[root + 11] = 0;

    const result = await read(rom);

    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "DS FNT has 1 declared directory row(s) not reached from the root.",
        ],
      },
    ]);
    expect(result.contents.get("fat/00002.bin")).toBeDefined();
    expect(result.contents.has("data/data/a.bin")).toBe(false);
  });

  it("classifies a DS ROM as an archive target by its header", async () => {
    const path = await write(ndsRomFixture(), "rom.bin");
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "nds" },
    });
  });

  it("inventories a DS ROM root with hashed entries", async () => {
    const graph = await inventoryArtifact(await write(ndsRomFixture()));
    expect(graph.manifest.root_format).toBe("nds");
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === "data/data/a.bin"),
    ).toMatchObject({
      hash_status: "verified",
      format_metadata: { kind: "nds-entry", role: "file", file_id: 2 },
    });
  });

  it("extracts ARM9, ARM7 and a selected file", async () => {
    const path = await write(ndsRomFixture());
    const snapshot = await scanCanonicalArtifactInventory(path);
    const selected = snapshot.occurrences
      .filter((row) =>
        ["arm9.bin", "arm7.bin", "data/readme.txt"].includes(row.logical_path),
      )
      .map((row) => row.occurrence_id);
    expect(selected).toHaveLength(3);
    const output = join(await createTestTempDirectory("rea-nds-out-"), "out");
    const extracted = await materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "nds",
        outputRoot: output,
        occurrenceIds: selected,
        environment: process.env,
        integrityPolicy: "fail",
      },
      path,
      snapshot,
    );
    expect(
      extracted.artifacts.map((artifact) => artifact.relative_path).sort(),
    ).toEqual(["arm7.bin", "arm9.bin", "data/readme.txt"]);
    expect(
      (await readFile(join(output, "arm7.bin"))).equals(
        Buffer.alloc(0x80, 0x77),
      ),
    ).toBe(true);
    expect(
      (await readFile(join(output, "data", "readme.txt"))).equals(
        NDS_FIXTURE_FILES.readme,
      ),
    ).toBe(true);
  });

  it("compares ARM9/overlay load declarations while ignoring layout-only FAT file IDs", async () => {
    const leftRom = ndsRomFixture();
    const rightRom = ndsRomFixture();
    rightRom.writeUInt32LE(NDS_FIXTURE.arm9.entry + 0x10, 0x24);
    rightRom.writeUInt32LE(0x0210_1000, NDS_FIXTURE.arm9OverlayTable + 4);
    resealNdsHeader(rightRom);

    const repackedRom = ndsRomFixture();
    const fat1Start = repackedRom.readUInt32LE(NDS_FIXTURE.fat + 8);
    const fat1End = repackedRom.readUInt32LE(NDS_FIXTURE.fat + 12);
    const fat2Start = repackedRom.readUInt32LE(NDS_FIXTURE.fat + 16);
    const fat2End = repackedRom.readUInt32LE(NDS_FIXTURE.fat + 20);
    repackedRom.writeUInt32LE(fat2Start, NDS_FIXTURE.fat + 8);
    repackedRom.writeUInt32LE(fat2End, NDS_FIXTURE.fat + 12);
    repackedRom.writeUInt32LE(fat1Start, NDS_FIXTURE.fat + 16);
    repackedRom.writeUInt32LE(fat1End, NDS_FIXTURE.fat + 20);
    repackedRom.writeUInt16LE(2, NDS_FIXTURE.fnt + 4);
    repackedRom.writeUInt16LE(1, NDS_FIXTURE.fnt + 12);

    const evidenceFor = async (rom: Buffer, name: string) => {
      const path = await write(rom, name);
      const inventory = artifactInventoryResultSchema.parse(
        await scanCanonicalArtifactInventory(path),
      );
      return observedFileInventoryEvidence(inventory, name, "nds");
    };

    const [leftGraph, rightGraph, repackedGraph] = await Promise.all([
      evidenceFor(leftRom, "left.nds"),
      evidenceFor(rightRom, "right.nds"),
      evidenceFor(repackedRom, "repacked.nds"),
    ]);

    const addressDiff = compareArtifacts(leftGraph, rightGraph);
    expect(
      addressDiff.changes.find((change) => change.logical_path === "arm9.bin"),
    ).toMatchObject({
      classification: "changed",
      dimensions: ["metadata"],
    });
    expect(
      addressDiff.changes.find(
        (change) => change.logical_path === "overlays/arm9/overlay_0000.bin",
      ),
    ).toMatchObject({
      classification: "changed",
      dimensions: ["metadata"],
    });
    expect(
      addressDiff.changes.find((change) => change.logical_path === "arm7.bin"),
    ).toBeUndefined();

    const repackedDiff = compareArtifacts(leftGraph, repackedGraph);
    expect(
      repackedDiff.changes.find(
        (change) => change.logical_path === "data/readme.txt",
      ),
    ).toBeUndefined();
    expect(
      repackedDiff.changes.find(
        (change) => change.logical_path === "data/data/a.bin",
      ),
    ).toBeUndefined();
  });
});
