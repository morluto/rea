import { describe, expect, it } from "vitest";
import {
  COREBOOT_CBFS_MAX_PATH_BYTES,
  COREBOOT_CBFS_SELF_MAX_SEGMENTS,
  COREBOOT_CBFS_SELF_SEGMENT_BYTES,
  COREBOOT_FMAP_AREAS_LIMIT,
  COREBOOT_FMAP_MAX_AREAS,
  createCorebootCbfsPathRegistry,
  findFmapOffset,
  hasCorebootCbfsEofMasterHeader,
  hasCorebootCbfsInteriorSignature,
  hasCorebootCbfsRootSignature,
  hasCorebootCbfsSignature,
  normalizeCorebootCbfsEntryPath,
  parseCorebootCbfsFileHeader,
  parseCorebootCbfsMasterHeader,
  parseCorebootFmap,
  parseCorebootLegacyStageHeader,
  parseCorebootSelfPayloadHeader,
  resolveCorebootCbfsEofHeaderOffset,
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

    // Parse 28-byte multi-segment SELF payload (CODE + DATA + ENTR).
    const selfBuf = buildSyntheticSelfPayload(
      0x0020_0000n,
      Buffer.from([0x90, 0xc3, 0x00, 0x00]),
      [Buffer.from("DATA_SEG")],
    );
    expect(parseCorebootSelfPayloadHeader(selfBuf)).toEqual({
      entryPoint: "0x200000",
      segmentCount: 2,
      segmentsCompressed: false,
      termination: "entry",
      unexpectedSegmentOffset: null,
      unexpectedSegmentType: null,
    });

    // Compressed SELF CODE segment reports segmentsCompressed: true.
    const lzmaSelf = Buffer.from(selfBuf);
    lzmaSelf.writeUInt32BE(1, 4); // CODE segment compression = LZMA
    expect(parseCorebootSelfPayloadHeader(lzmaSelf)).toEqual({
      entryPoint: "0x200000",
      segmentCount: 2,
      segmentsCompressed: true,
      termination: "entry",
      unexpectedSegmentOffset: null,
      unexpectedSegmentType: null,
    });

    // Unterminated SELF payload filling the 64-segment probe reports truncated-by-probe.
    const bigSelf = Buffer.alloc(
      (COREBOOT_CBFS_SELF_MAX_SEGMENTS + 2) * COREBOOT_CBFS_SELF_SEGMENT_BYTES,
    );
    for (let i = 0; i < COREBOOT_CBFS_SELF_MAX_SEGMENTS + 2; i++) {
      bigSelf.write("CODE", i * COREBOOT_CBFS_SELF_SEGMENT_BYTES, "ascii");
    }
    expect(
      parseCorebootSelfPayloadHeader(
        bigSelf.subarray(
          0,
          COREBOOT_CBFS_SELF_MAX_SEGMENTS * COREBOOT_CBFS_SELF_SEGMENT_BYTES,
        ),
        bigSelf.length,
      ),
    ).toEqual({
      entryPoint: null,
      segmentCount: COREBOOT_CBFS_SELF_MAX_SEGMENTS,
      segmentsCompressed: null,
      termination: "truncated-by-probe",
      unexpectedSegmentOffset: null,
      unexpectedSegmentType: null,
    });

    // Short SELF table ending without ENTR reports missing-entry (never complete).
    const shortSelf = Buffer.alloc(COREBOOT_CBFS_SELF_SEGMENT_BYTES, 0);
    shortSelf.write("CODE", 0, "ascii");
    expect(parseCorebootSelfPayloadHeader(shortSelf, shortSelf.length)).toEqual(
      {
        entryPoint: null,
        segmentCount: 1,
        segmentsCompressed: null,
        termination: "missing-entry",
        unexpectedSegmentOffset: null,
        unexpectedSegmentType: null,
      },
    );

    // SELF table hitting an unknown tag after a valid segment reports unknown-segment-type.
    const badTagSelf = Buffer.alloc(COREBOOT_CBFS_SELF_SEGMENT_BYTES * 2, 0);
    badTagSelf.write("CODE", 0, "ascii");
    badTagSelf.write("BOGS", COREBOOT_CBFS_SELF_SEGMENT_BYTES, "ascii");
    expect(
      parseCorebootSelfPayloadHeader(badTagSelf, badTagSelf.length),
    ).toEqual({
      entryPoint: null,
      segmentCount: 1,
      segmentsCompressed: null,
      termination: "unknown-segment-type",
      unexpectedSegmentOffset: COREBOOT_CBFS_SELF_SEGMENT_BYTES,
      unexpectedSegmentType: 0x424f_4753,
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

  it("recognizes 4-byte-aligned FMAP and 4096-byte-padded LARCHIVE headers using shared rules", () => {
    // FMAP at offset 4 with CBFS beyond the 4 KiB scan window.
    const rom4 = buildCorebootCbfsRom({
      fmapOffset: 4,
      cbfsStart: 0x2000,
      romSize: 0x4000,
    });
    expect(findFmapOffset(rom4, 4096)).toBe(4);
    expect(
      hasCorebootCbfsRootSignature(rom4.subarray(0, 4096), rom4.length),
    ).toBe(false);
    expect(
      hasCorebootCbfsInteriorSignature(rom4.subarray(0, 4096), rom4.length),
    ).toBe(true);
    expect(hasCorebootCbfsSignature(rom4.subarray(0, 4096), rom4.length)).toBe(
      true,
    );

    // Direct CBFS starting with a 4096-byte-padded aligned stage entry.
    const paddedRom = buildCorebootCbfsRom({
      includeFmap: false,
      includeMasterHeader: false,
      romSize: 0x4000,
      entries: [
        {
          name: "fallback/fsp",
          type: 0x60,
          data: Buffer.from("FSP_ALIGNED_PAYLOAD"),
          dataOffset: 4096,
        },
      ],
    });
    expect(
      hasCorebootCbfsSignature(paddedRom.subarray(0, 256), paddedRom.length),
    ).toBe(true);
    const parsedPadded = parseCorebootCbfsFileHeader(
      paddedRom.subarray(0, 256),
      0,
      { availableRegionBytes: paddedRom.length },
    );
    expect(parsedPadded.ok).toBe(true);
    if (!parsedPadded.ok) return;
    expect(parsedPadded.value.name).toBe("fallback/fsp");
    expect(parsedPadded.value.dataOffset).toBe(4096);
    expect(parsedPadded.value.metadataTruncatedBySlice).toBe(false);
  });

  it("preserves unknown compression and limitations for broken or undersized CBFS attributes", () => {
    // Undersized BCZL attribute (12 bytes instead of 16).
    const shortBczl = Buffer.alloc(12);
    shortBczl.write("BCZL", 0, "ascii");
    shortBczl.writeUInt32BE(12, 4);
    shortBczl.writeUInt32BE(1, 8);
    const romShortBczl = buildCorebootCbfsRom({
      includeFmap: false,
      includeMasterHeader: false,
      entries: [
        {
          name: "fallback/stage",
          type: 0x11,
          data: Buffer.from("COMPRESSED_OR_CORRUPT"),
          rawAttributes: shortBczl,
        },
      ],
    });
    const parsedShort = parseCorebootCbfsFileHeader(
      romShortBczl.subarray(0, 256),
      0,
      { availableRegionBytes: romShortBczl.length },
    );
    expect(parsedShort.ok).toBe(true);
    if (!parsedShort.ok) return;
    expect(parsedShort.value.compression).toBe("unknown");
    expect(parsedShort.value.unreadableFields).toEqual([
      "compression",
      "decompressed_size",
    ]);
    expect(parsedShort.value.attributeLimitations.length).toBeGreaterThan(0);

    // Undersized StgH attribute (16 < 24) marks only stage fields unreadable (distinct from absent StgH).
    const shortStgh = Buffer.alloc(16);
    shortStgh.write("StgH", 0, "ascii");
    shortStgh.writeUInt32BE(16, 4);
    const romShortStgh = buildCorebootCbfsRom({
      includeFmap: false,
      includeMasterHeader: false,
      entries: [
        {
          name: "fallback/bad_stgh",
          type: 0x11,
          data: Buffer.from("STAGE"),
          rawAttributes: shortStgh,
        },
      ],
    });
    const parsedShortStgh = parseCorebootCbfsFileHeader(
      romShortStgh.subarray(0, 256),
      0,
      { availableRegionBytes: romShortStgh.length },
    );
    expect(parsedShortStgh.ok).toBe(true);
    if (!parsedShortStgh.ok) return;
    expect(parsedShortStgh.value.loadAddress).toBeNull();
    expect(parsedShortStgh.value.unreadableFields).toEqual([
      "entry_offset",
      "load_address",
      "memory_length",
    ]);

    // 200 repeated 8-byte undersized StgH attributes aggregate into 1 warning (no memory blowup).
    const repeatedStgh = Buffer.alloc(200 * 8);
    for (let i = 0; i < 200; i++) {
      repeatedStgh.write("StgH", i * 8, "ascii");
      repeatedStgh.writeUInt32BE(8, i * 8 + 4);
    }
    const romRepeatedStgh = buildCorebootCbfsRom({
      includeFmap: false,
      includeMasterHeader: false,
      romSize: 0x4000,
      entries: [
        {
          name: "fallback/flood_stgh",
          type: 0x11,
          data: Buffer.from("STAGE"),
          rawAttributes: repeatedStgh,
        },
      ],
    });
    const parsedFlood = parseCorebootCbfsFileHeader(
      romRepeatedStgh.subarray(0, 4096),
      0,
      { availableRegionBytes: romRepeatedStgh.length },
    );
    expect(parsedFlood.ok).toBe(true);
    if (!parsedFlood.ok) return;
    expect(parsedFlood.value.attributeLimitations).toHaveLength(1);
    expect(parsedFlood.value.attributeLimitations[0]).toContain(
      "and 199 more in this header",
    );

    // Invalid attribute length (4 < 8) truncates attribute chain before compression is known.
    const badAttr = Buffer.alloc(12);
    badAttr.write("BCSP", 0, "ascii");
    badAttr.writeUInt32BE(4, 4);
    const romBadAttr = buildCorebootCbfsRom({
      includeFmap: false,
      includeMasterHeader: false,
      entries: [
        {
          name: "fallback/stage",
          type: 0x11,
          data: Buffer.from("STAGE"),
          rawAttributes: badAttr,
        },
      ],
    });
    const parsedBad = parseCorebootCbfsFileHeader(
      romBadAttr.subarray(0, 256),
      0,
      { availableRegionBytes: romBadAttr.length },
    );
    expect(parsedBad.ok).toBe(true);
    if (!parsedBad.ok) return;
    expect(parsedBad.value.compression).toBe("unknown");
    expect(parsedBad.value.unreadableFields).toEqual([
      "compression",
      "declared_hash_algorithm",
      "declared_hash_hex",
      "decompressed_size",
      "entry_offset",
      "load_address",
      "memory_length",
    ]);
    expect(parsedBad.value.attributeLimitations.length).toBeGreaterThan(0);
  });

  it("discovers legacy no-FMAP CBFS ROMs beyond 4 KiB via EOF-4 ORBC pointer", async () => {
    const legacyRom = buildCorebootCbfsRom({
      includeFmap: false,
      cbfsStart: 0x3000,
      romSize: 0x8000,
      includeMasterHeader: true,
      writeEofPointer: true,
    });
    // Prefix alone (first 8 KiB) has no FMAP or LARCHIVE.
    expect(
      hasCorebootCbfsSignature(legacyRom.subarray(0, 0x2000), legacyRom.length),
    ).toBe(false);
    // Full-buffer signature check and bounded EOF-4 probe both discover ORBC.
    expect(hasCorebootCbfsSignature(legacyRom)).toBe(true);
    expect(
      resolveCorebootCbfsEofHeaderOffset(
        legacyRom.subarray(legacyRom.length - 4),
        legacyRom.length,
      ),
    ).not.toBeNull();
    expect(
      await hasCorebootCbfsEofMasterHeader(legacyRom.length, async (off, len) =>
        legacyRom.subarray(off, off + len),
      ),
    ).toBe(true);
    expect(
      await hasCorebootCbfsEofMasterHeader(0x8000, async (_off, len) =>
        Buffer.alloc(len, 0xff),
      ),
    ).toBe(false);
  });

  it("defers UTF-8 validation across partial 256-byte slices and bounds deep/large CBFS paths before prefix allocation", () => {
    // 231 ASCII bytes + 'é' (0xC3 0xA9): byte 255 holds only 0xC3 in a 256-byte slice.
    const splitName = `${"a".repeat(231)}é`;
    const splitRom = buildCorebootCbfsRom({
      includeFmap: false,
      includeMasterHeader: false,
      entries: [{ name: splitName, type: 0x50, data: Buffer.from("SPLIT_OK") }],
    });
    const pass1 = parseCorebootCbfsFileHeader(splitRom.subarray(0, 256), 0, {
      availableRegionBytes: splitRom.length,
      allowPartialSlice: true,
    });
    expect(pass1.ok).toBe(true);
    if (!pass1.ok) return;
    expect(pass1.value.metadataTruncatedBySlice).toBe(true);

    const pass2 = parseCorebootCbfsFileHeader(
      splitRom.subarray(0, pass1.value.relativeDataOffset),
      0,
      { availableRegionBytes: splitRom.length },
    );
    expect(pass2.ok).toBe(true);
    if (!pass2.ok) return;
    expect(pass2.value.name).toBe(splitName);
    expect(pass2.value.metadataTruncatedBySlice).toBe(false);

    // Deep nested key (> 16 segments) flattens directly under cbfs/ with zero new directory prefixes.
    const deepReg = createCorebootCbfsPathRegistry();
    const deepKey = Array.from({ length: 100 }, (_, i) => `d${String(i)}`).join(
      "/",
    );
    const deepAlloc = normalizeCorebootCbfsEntryPath(deepKey, 0x1000, deepReg);
    expect(deepAlloc).toEqual({
      ok: true,
      path: "cbfs/entry_0x1000.bin",
      sanitized: true,
    });
    expect(deepReg.directories.size).toBe(1);

    // Aggregate retained path/name bytes above COREBOOT_CBFS_MAX_PATH_BYTES are rejected before insertion.
    const capReg = createCorebootCbfsPathRegistry();
    capReg.retainedPathBytes = COREBOOT_CBFS_MAX_PATH_BYTES - 16;
    const overCap = normalizeCorebootCbfsEntryPath(
      "exceeds_budget_name.bin",
      0x2000,
      capReg,
    );
    expect(overCap.ok).toBe(false);
    expect(capReg.files.size).toBe(0);
  });

  it("allocates collision-free paths for flat CBFS names, prefix conflicts, and generated-name collisions, and refuses excess FMAP areas", () => {
    const registry = createCorebootCbfsPathRegistry();
    expect(normalizeCorebootCbfsEntryPath("config", 0x400, registry)).toEqual({
      ok: true,
      path: "cbfs/config",
      sanitized: false,
    });
    expect(
      normalizeCorebootCbfsEntryPath("config__0x800", 0x600, registry),
    ).toEqual({
      ok: true,
      path: "cbfs/config__0x800",
      sanitized: false,
    });
    // Duplicate "config" at 0x800 must NOT collide with existing "config__0x800".
    const dupConfig = normalizeCorebootCbfsEntryPath("config", 0x800, registry);
    expect(dupConfig.ok).toBe(true);
    if (!dupConfig.ok) return;
    expect(dupConfig.sanitized).toBe(true);
    expect(dupConfig.path).not.toBe("cbfs/config");
    expect(dupConfig.path).not.toBe("cbfs/config__0x800");

    // Prefix conflict: file "a" followed by nested "a/b" (and vice versa "d/e" then "d").
    expect(normalizeCorebootCbfsEntryPath("a", 0x900, registry)).toEqual({
      ok: true,
      path: "cbfs/a",
      sanitized: false,
    });
    const ab = normalizeCorebootCbfsEntryPath("a/b", 0xa00, registry);
    expect(ab.ok).toBe(true);
    if (!ab.ok) return;
    expect(ab.sanitized).toBe(true);
    expect(ab.path.startsWith("cbfs/a/")).toBe(false);

    expect(normalizeCorebootCbfsEntryPath("d/e", 0xb00, registry)).toEqual({
      ok: true,
      path: "cbfs/d/e",
      sanitized: false,
    });
    const dFile = normalizeCorebootCbfsEntryPath("d", 0xc00, registry);
    expect(dFile.ok).toBe(true);
    if (!dFile.ok) return;
    expect(dFile.sanitized).toBe(true);
    expect(dFile.path).not.toBe("cbfs/d");

    expect(
      normalizeCorebootCbfsEntryPath("../etc/passwd", 0xd00, registry),
    ).toEqual({
      ok: true,
      path: "cbfs/entry_0xd00.bin",
      sanitized: true,
    });

    const rom = buildCorebootCbfsRom();
    const truncFmap = parseCorebootFmap(rom.subarray(0, 40), 0, 40);
    expect(truncFmap.ok).toBe(false);
    if (!truncFmap.ok) expect(truncFmap.error.kind).toBe("truncated");

    // Excess FMAP area count produces a typed limit failure.
    const hugeFmap = Buffer.alloc(64, 0);
    hugeFmap.write("__FMAP__", 0, "ascii");
    hugeFmap[8] = 1;
    hugeFmap[9] = 1;
    hugeFmap.writeUInt16LE(COREBOOT_FMAP_MAX_AREAS + 1, 54);
    const limitFmap = parseCorebootFmap(hugeFmap, 0, hugeFmap.length);
    expect(limitFmap.ok).toBe(false);
    if (!limitFmap.ok) {
      expect(limitFmap.error.kind).toBe("limit");
      if (limitFmap.error.failure.kind === "limit") {
        expect(limitFmap.error.failure.limit.name).toBe(
          COREBOOT_FMAP_AREAS_LIMIT,
        );
      }
    }

    const badLarchive = Buffer.alloc(64, 0);
    badLarchive.write("LARCHIVE", 0, "ascii");
    badLarchive.writeUInt32BE(8, 20); // dataOff < 24 -> malformed
    const malformed = parseCorebootCbfsFileHeader(badLarchive, 0);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.error.kind).toBe("malformed");
  });
});
