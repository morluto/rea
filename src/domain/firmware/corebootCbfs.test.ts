import { describe, expect, it } from "vitest";
import {
  findFmapOffset,
  hasCorebootCbfsSignature,
  normalizeCorebootCbfsEntryPath,
  parseCorebootCbfsFileHeader,
  parseCorebootCbfsMasterHeader,
  parseCorebootFmap,
  parseCorebootLegacyStageHeader,
  parseCorebootSelfPayloadHeader,
} from "./corebootCbfs.js";
import {
  buildCorebootCbfsRom,
  buildSyntheticSelfPayload,
} from "./corebootCbfs.fixture.js";

describe("Coreboot CBFS & FMAP parser", () => {
  it("recognizes FMAP-backed and standalone LARCHIVE CBFS ROMs and rejects unrelated bytes", () => {
    expect(hasCorebootCbfsSignature(buildCorebootCbfsRom())).toBe(true);
    expect(
      hasCorebootCbfsSignature(
        buildCorebootCbfsRom({ includeFmap: false, includeMasterHeader: true }),
      ),
    ).toBe(true);
    expect(
      hasCorebootCbfsSignature(Buffer.from("\x7fELF\x02\x01\x01\x00")),
    ).toBe(false);
    // Bogus LARCHIVE with zero data offset is rejected.
    const bad = Buffer.alloc(64, 0);
    bad.write("LARCHIVE", 0, "ascii");
    expect(hasCorebootCbfsSignature(bad)).toBe(false);
  });

  it("parses FMAP areas, CBFS master header, LARCHIVE extended attributes, and SELF payload headers", () => {
    const rom = buildCorebootCbfsRom({
      architecture: 0xc001_d0de, // riscv
    });
    const fmapOff = findFmapOffset(rom);
    expect(fmapOff).toBe(0);

    const fmap = parseCorebootFmap(rom, 0, rom.length);
    expect(fmap.ok).toBe(true);
    if (!fmap.ok) return;
    expect(fmap.value.name).toBe("FLASH");
    expect(fmap.value.areas.map((a) => a.name)).toEqual([
      "BIOS",
      "FMAP",
      "COREBOOT",
    ]);
    expect(fmap.value.areas[1]?.flags).toEqual(["static", "ro"]);

    // Verify ORBC master header via top-of-ROM relative pointer.
    const rel = rom.readInt32LE(rom.length - 4);
    const mhOff = rom.length + rel;
    const mh = parseCorebootCbfsMasterHeader(
      rom.subarray(mhOff, mhOff + 32),
      mhOff,
    );
    expect(mh).toMatchObject({
      version: "v2",
      rom_size: rom.length,
      alignment: 64,
      architecture: "riscv",
    });

    // Parse fallback/romstage entry with BCZL + StgH + hsaH attributes.
    const romstageOff = rom.indexOf(Buffer.from("fallback/romstage")) - 24;
    const entry = parseCorebootCbfsFileHeader(
      rom.subarray(romstageOff, romstageOff + 256),
      romstageOff,
    );
    expect(entry.ok).toBe(true);
    if (!entry.ok) return;
    expect(entry.value).toMatchObject({
      name: "fallback/romstage",
      fileType: "stage",
      compression: "none",
      loadAddress: "0xfffe0000",
      entryOffset: 0x10,
      memoryLength: 0x2000,
      declaredHashAlgorithm: "sha256",
      declaredHashHex: "a".repeat(64),
    });

    // Parse SELF payload segments.
    const selfBuf = buildSyntheticSelfPayload(0x0020_0000n);
    expect(parseCorebootSelfPayloadHeader(selfBuf)).toEqual({
      entryPoint: "0x200000",
      segmentCount: 1,
    });

    // Parse legacy CBFS_TYPE_LEGACY_STAGE (0x10) 28-byte subheader.
    const legacyStage = Buffer.alloc(28);
    legacyStage.writeUInt32LE(1, 0); // lzma
    legacyStage.writeBigUInt64LE(0xfffc_0320n, 4); // entry
    legacyStage.writeBigUInt64LE(0xfffc_0300n, 12); // load
    legacyStage.writeUInt32LE(15784, 20); // stored len
    legacyStage.writeUInt32LE(182008, 24); // memlen
    expect(parseCorebootLegacyStageHeader(legacyStage, 15812)).toEqual({
      compression: "lzma",
      loadAddress: "0xfffc0300",
      entryOffset: 0x20,
      memoryLength: 182008,
    });
    expect(parseCorebootLegacyStageHeader(legacyStage, 100)).toBeNull();
  });

  it("sanitizes unsafe/duplicate CBFS names and refuses truncated/malformed headers", () => {
    const used = new Set<string>(["cbfs/config"]);
    expect(
      normalizeCorebootCbfsEntryPath("../etc/passwd", 0x400, used),
    ).toEqual({
      path: "cbfs/entry_0x400.bin",
      sanitized: true,
    });
    expect(normalizeCorebootCbfsEntryPath("config", 0x800, used)).toEqual({
      path: "cbfs/config__0x800",
      sanitized: true,
    });

    const rom = buildCorebootCbfsRom();
    const truncFmap = parseCorebootFmap(rom.subarray(0, 40), 0, 40);
    expect(truncFmap.ok).toBe(false);
    if (!truncFmap.ok) expect(truncFmap.error.kind).toBe("truncated");

    const badLarchive = Buffer.alloc(64, 0);
    badLarchive.write("LARCHIVE", 0, "ascii");
    badLarchive.writeUInt32BE(8, 20); // dataOff < 24 -> malformed
    const malformed = parseCorebootCbfsFileHeader(badLarchive, 0);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.error.kind).toBe("malformed");
  });
});
