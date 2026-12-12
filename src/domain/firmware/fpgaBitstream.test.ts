import { describe, expect, it } from "vitest";
import {
  FPGA_BITSTREAM_MAX_FILE_BYTES,
  createFpgaBitstreamDecoder,
  parseFpgaBitstream,
} from "./fpgaBitstream.js";
import {
  buildLatticeIce40Bitstream,
  buildLatticeIce40MultibootBitstream,
  buildSyntheticRv32iFirmware,
  buildXilinx7Bitstream,
} from "./fpgaBitstream.fixture.js";
import { recognizeFpgaBitstreamPrefix } from "./fpgaBitstreamRecognition.js";
import {
  XILINX7_BRAM_MINOR_FRAMES,
  XILINX7_FRAME_BYTES,
  XILINX7_RAMB18_DATA_BYTES,
  XILINX7_RAMB18_PARITY_BYTES,
  decodeXilinx7Far,
  decodeXilinx7Ramb18,
  encodeXilinx7Far,
  encodeXilinx7Ramb18IntoFrames,
  interleaveXilinx7Ramb36Data,
  lookupXilinx7Device,
} from "./xilinx7Bitstream.js";

describe("FPGA bitstream recognition", () => {
  it("recognizes Xilinx .bit, raw .bin, bit-swapped .bin, and Lattice iCE40 .bin", () => {
    expect(recognizeFpgaBitstreamPrefix(buildXilinx7Bitstream())).toBe(
      "xilinx-7series-bit",
    );
    expect(
      recognizeFpgaBitstreamPrefix(buildXilinx7Bitstream({ container: "bin" })),
    ).toBe("xilinx-7series-bin");
    expect(
      recognizeFpgaBitstreamPrefix(
        buildXilinx7Bitstream({ container: "bin", bitSwapped: true }),
      ),
    ).toBe("xilinx-7series-bin");
    expect(
      recognizeFpgaBitstreamPrefix(
        buildLatticeIce40Bitstream({ comments: ["icestorm test"] }),
      ),
    ).toBe("lattice-ice40-bin");
  });

  it("rejects unrelated files and bare sync bytes without valid headers", () => {
    expect(
      recognizeFpgaBitstreamPrefix(Buffer.from("\x7fELF\x02\x01\x01\x00")),
    ).toBeUndefined();
    expect(
      recognizeFpgaBitstreamPrefix(
        Buffer.from([0xaa, 0x99, 0x55, 0x66, 0xde, 0xad, 0xbe, 0xef]),
      ),
    ).toBeUndefined();
    expect(
      recognizeFpgaBitstreamPrefix(Buffer.from([0x7e, 0xaa, 0x99, 0x7e, 0xff])),
    ).toBeUndefined();
  });
});

describe("Xilinx 7-Series bitstream decoder", () => {
  it("parses .bit headers, IDCODE, MultiBoot, CLB frames, and de-swizzles RAMB18 BRAM across normal and bit-swapped images", () => {
    const fwY0 = buildSyntheticRv32iFirmware({
      size: XILINX7_RAMB18_DATA_BYTES,
    });
    const fwY1 = Buffer.alloc(XILINX7_RAMB18_DATA_BYTES);
    for (let i = 0; i < fwY1.length; i++) fwY1[i] = (i * 37 + 13) & 0xff;
    const parityY0 = Buffer.alloc(XILINX7_RAMB18_PARITY_BYTES);
    parityY0[0] = 0xa5;
    parityY0[255] = 0x5a;

    const clb0 = Buffer.alloc(XILINX7_FRAME_BYTES, 0x11);
    const clb1 = Buffer.alloc(XILINX7_FRAME_BYTES, 0x22);

    const bitImage = buildXilinx7Bitstream({
      container: "bit",
      designName: "picorv32_soc;UserID=0X12345678",
      partName: "7a35ticsg324-1L",
      buildDate: "2026/05/01",
      buildTime: "09:30:00",
      idcode: 0x1362_d093, // Rev 1 XC7A35T
      mask: 0xffff_ffff,
      ctl0: (1 << 3) | (1 << 4) | (1 << 10), // PERSIST=1, SBITS=01, CONFIGFALLBACK=1
      cor0: 0x0000_3fe5,
      wbstar: (2 << 30) | (1 << 29) | 0x0040_0000,
      triggerIprog: true,
      clbFrames: [clb0, clb1],
      brams: [
        { tileIndex: 0, yIndex: 0, data: fwY0, parity: parityY0 },
        { tileIndex: 7, yIndex: 1, data: fwY1 }, // above HCLK word 50!
      ],
    });

    const parsed = parseFpgaBitstream(bitImage);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const { metadata, regions, complete } = parsed.value;
    expect(complete).toBe(true);
    expect(metadata.vendor).toBe("xilinx");
    expect(metadata.variant).toBe("xilinx-7series-bit");
    expect(metadata.family).toBe("artix-7");
    expect(metadata.device_name).toBe("XC7A35T");
    expect(metadata.idcode).toBe(0x1362_d093);
    expect(metadata.bit_order).toBe("normal");
    expect(metadata.header).toMatchObject({
      design_name: "picorv32_soc;UserID=0X12345678",
      part_name: "7a35ticsg324-1L",
      build_date: "2026/05/01",
      build_time: "09:30:00",
    });
    expect(metadata.security).toMatchObject({
      encrypted: false,
      key_source: "none",
      readback_security: "readback-disabled",
      persist_enabled: true,
      config_fallback_disabled: true,
      crc_status: "valid",
    });
    expect(metadata.boot).toMatchObject({
      iprog_triggered: true,
      multiboot_targets: [
        { start_address: 0x0040_0000, rs_bits: 2, rs_ts_b: true },
      ],
    });
    expect(metadata.frames).toMatchObject({
      frame_bytes: 404,
      clb_frames: 2,
      bram_frames: 128,
      bram_regions_extracted: 2,
      duplicate_far_overwrites: 0,
    });

    const y0Entry = regions.find(
      (r) => r.path === "bram/bt1_top_r00_c000_t00_y0.bin",
    );
    const y1Entry = regions.find(
      (r) => r.path === "bram/bt1_top_r00_c000_t07_y1.bin",
    );
    expect(y0Entry).toBeDefined();
    expect(y1Entry).toBeDefined();
    expect(Buffer.from(y0Entry!.bytes).equals(fwY0)).toBe(true);
    expect(Buffer.from(y1Entry!.bytes).equals(fwY1)).toBe(true);
    expect(y0Entry!.formatMetadata.has_parity_bits).toBe(true);
    expect(y0Entry!.formatMetadata.parity_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(y1Entry!.formatMetadata.has_parity_bits).toBe(false);
    expect(y1Entry!.formatMetadata.parity_sha256).toBeNull();

    // Bit-swapped raw .bin produces identical CLB and BRAM regions.
    const swappedBin = buildXilinx7Bitstream({
      container: "bin",
      bitSwapped: true,
      idcode: 0x1362_d093,
      clbFrames: [clb0, clb1],
      brams: [
        { tileIndex: 0, yIndex: 0, data: fwY0, parity: parityY0 },
        { tileIndex: 7, yIndex: 1, data: fwY1 },
      ],
    });
    const parsedSwapped = parseFpgaBitstream(swappedBin);
    expect(parsedSwapped.ok).toBe(true);
    if (!parsedSwapped.ok) return;
    expect(parsedSwapped.value.metadata.bit_order).toBe("bit-swapped");
    const swappedY0 = parsedSwapped.value.regions.find(
      (r) => r.path === "bram/bt1_top_r00_c000_t00_y0.bin",
    );
    expect(Buffer.from(swappedY0!.bytes).equals(fwY0)).toBe(true);
  });

  it("interleaves RAMB18_Y0 (even) and RAMB18_Y1 (odd) bits into RAMB36 data", () => {
    const y0 = new Uint8Array(XILINX7_RAMB18_DATA_BYTES);
    const y1 = new Uint8Array(XILINX7_RAMB18_DATA_BYTES);
    y0[0] = 0b0000_1111; // even output bits 0,2,4,6
    y1[0] = 0b0000_0011; // odd output bits 1,3
    const combined = interleaveXilinx7Ramb36Data(y0, y1);
    expect(combined.length).toBe(4096);
    expect(combined[0]).toBe(0b0101_1111);
  });

  it("round-trips FAR encoding/decoding and all 7-Series IDCODE families", () => {
    const far = encodeXilinx7Far({
      blockType: 1,
      half: 1,
      row: 3,
      column: 42,
      minor: 127,
    });
    expect(decodeXilinx7Far(far)).toEqual({
      raw: far,
      blockType: 1,
      half: 1,
      row: 3,
      column: 42,
      minor: 127,
    });
    expect(lookupXilinx7Device(0x2372_7093)).toEqual({
      name: "XC7Z020",
      family: "zynq-7000",
    });
    expect(lookupXilinx7Device(0x0399_9093)).toEqual({
      name: null,
      family: "7-series",
    });
    expect(lookupXilinx7Device(0x1234_5678)).toEqual({
      name: null,
      family: "unknown",
    });

    // Direct tile round-trip on tile 9 (top tile above HCLK word 50).
    const frames = Array.from(
      { length: XILINX7_BRAM_MINOR_FRAMES },
      () => new Uint8Array(XILINX7_FRAME_BYTES),
    );
    const pattern = new Uint8Array(XILINX7_RAMB18_DATA_BYTES);
    for (let i = 0; i < pattern.length; i++) pattern[i] = (i ^ 0x5c) & 0xff;
    encodeXilinx7Ramb18IntoFrames(frames, 9, 1, pattern);
    const map = new Map(frames.map((buf, idx) => [idx, buf]));
    const decoded = decodeXilinx7Ramb18(map, 9, 1);
    expect(Buffer.from(decoded.data).equals(Buffer.from(pattern))).toBe(true);
  });

  it("keeps encrypted bitstreams opaque without emitting plaintext fabric or BRAM", () => {
    const iv = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const ciphertext = Buffer.alloc(1024, 0xee);
    const enc = buildXilinx7Bitstream({
      mask: 0xffff_ffff,
      ctl0: (1 << 31) | (1 << 6) | (2 << 4), // EFUSE_KEY=1, DEC=1, SBITS=10
      cbcIv: iv,
      encryptedFdriBytes: ciphertext,
      includeDesync: false,
      includeCrc: false,
    });
    const parsed = parseFpgaBitstream(enc);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.complete).toBe(false);
    expect(parsed.value.metadata.security).toMatchObject({
      encrypted: true,
      key_source: "efuse",
      readback_security: "readback-and-reconfig-disabled",
      cbc_iv_present: true,
      cbc_iv_hex: "00112233445566778899aabbccddeeff",
    });
    const paths = parsed.value.regions.map((r) => r.path);
    expect(paths).toEqual(["config/registers.json", "encrypted/payload.bin"]);
    const encEntry = parsed.value.regions[1]!;
    expect(encEntry.encrypted).toBe(true);
    expect(encEntry.declaredSize).toBe(1024);
    expect(encEntry.bytes.length).toBe(0);
  });

  it("detects duplicate FAR overwrites and trailing hidden payloads", () => {
    const clb0 = Buffer.alloc(XILINX7_FRAME_BYTES, 0x10);
    const clb0Patched = Buffer.alloc(XILINX7_FRAME_BYTES, 0x99);
    const trailing = Buffer.from("HIDDEN_APP_PAYLOAD");
    const img = buildXilinx7Bitstream({
      clbFrames: [clb0],
      duplicateClbFrame0: clb0Patched,
      appendAfterBitPayload: trailing,
    });
    const parsed = parseFpgaBitstream(img);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.complete).toBe(false);
    expect(parsed.value.metadata.frames.duplicate_far_overwrites).toBe(1);
    expect(parsed.value.metadata.trailing_bytes).toBe(trailing.length);
    expect(parsed.value.metadata.trailing_padding_only).toBe(false);

    const clbEntry = parsed.value.regions.find(
      (r) => r.path === "frames/clb_logic.bin",
    );
    expect(Buffer.from(clbEntry!.bytes).equals(clb0Patched)).toBe(true);
    expect(clbEntry!.formatMetadata.overwrite_count).toBe(1);

    const trailingEntry = parsed.value.regions.find(
      (r) => r.path === "trailing/payload.bin",
    );
    expect(Buffer.from(trailingEntry!.bytes).equals(trailing)).toBe(true);
  });

  it("refuses truncated, malformed, and over-limit Xilinx bitstreams cleanly", () => {
    const valid = buildXilinx7Bitstream();
    const truncHeader = parseFpgaBitstream(valid.subarray(0, 20));
    expect(truncHeader.ok).toBe(false);
    if (!truncHeader.ok) expect(truncHeader.error.kind).toBe("truncated");

    const truncPayload = parseFpgaBitstream(
      valid.subarray(0, valid.length - 8),
    );
    expect(truncPayload.ok).toBe(false);
    if (!truncPayload.ok) expect(truncPayload.error.kind).toBe("truncated");

    const tooBig = createFpgaBitstreamDecoder(
      FPGA_BITSTREAM_MAX_FILE_BYTES + 1,
    );
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.error.kind).toBe("limit");

    const overBudget = parseFpgaBitstream(
      buildXilinx7Bitstream({
        clbFrames: [
          Buffer.alloc(XILINX7_FRAME_BYTES, 1),
          Buffer.alloc(XILINX7_FRAME_BYTES, 2),
        ],
      }),
      200,
    );
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) {
      expect(overBudget.error.kind).toBe("limit");
      expect(overBudget.error.readerLimit?.parameter).toBe(
        "artifact_limits.expanded_bytes",
      );
    }
  });

  it("verifies Xilinx 7-Series CRC-32C mismatches, MFWR compression, and DEBUGBITSTREAM LOUT framing", () => {
    const clb0 = Buffer.alloc(XILINX7_FRAME_BYTES, 0x77);
    const clb1 = Buffer.alloc(XILINX7_FRAME_BYTES, 0x88);

    // Corrupted UG470 CRC-32C sets crc_status="invalid" and complete=false.
    const badCrc = parseFpgaBitstream(
      buildXilinx7Bitstream({ clbFrames: [clb0], corruptCrc: true }),
    );
    expect(badCrc.ok).toBe(true);
    if (!badCrc.ok) return;
    expect(badCrc.value.metadata.security.crc_status).toBe("invalid");
    expect(badCrc.value.complete).toBe(false);

    // COMPRESS=TRUE MFWR replicates the last FDRI frame to another FAR without warnings.
    const targetFar = encodeXilinx7Far({
      blockType: 0,
      half: 0,
      row: 0,
      column: 2,
      minor: 0,
    });
    const mfwParsed = parseFpgaBitstream(
      buildXilinx7Bitstream({
        clbFrames: [clb0],
        mfwCopyToFar: targetFar,
      }),
    );
    expect(mfwParsed.ok).toBe(true);
    if (!mfwParsed.ok) return;
    expect(mfwParsed.value.complete).toBe(true);
    expect(mfwParsed.value.metadata.security.crc_status).toBe("valid");
    expect(mfwParsed.value.metadata.frames.clb_frames).toBe(2);
    expect(mfwParsed.value.limitations).toEqual([]);

    // Trailing UG470 all-zero pipeline flush frame in a multi-frame WCFG FDRI does not write an extra frame.
    const flushedParsed = parseFpgaBitstream(
      buildXilinx7Bitstream({
        clbFrames: [clb0, Buffer.alloc(XILINX7_FRAME_BYTES)],
      }),
    );
    expect(flushedParsed.ok).toBe(true);
    if (!flushedParsed.ok) return;
    expect(flushedParsed.value.metadata.frames.clb_frames).toBe(1);
    expect(flushedParsed.value.metadata.frames.duplicate_far_overwrites).toBe(
      0,
    );

    // DEBUGBITSTREAM LOUT framing tags each 1-frame FDRI without false overwrites.
    const dbgParsed = parseFpgaBitstream(
      buildXilinx7Bitstream({
        clbFrames: [clb0, clb1],
        debugLoutStyle: true,
      }),
    );
    expect(dbgParsed.ok).toBe(true);
    if (!dbgParsed.ok) return;
    expect(dbgParsed.value.complete).toBe(true);
    expect(dbgParsed.value.metadata.security.crc_status).toBe("valid");
    expect(dbgParsed.value.metadata.frames.clb_frames).toBe(2);
    expect(dbgParsed.value.metadata.frames.duplicate_far_overwrites).toBe(0);
  });
});

describe("Lattice iCE40 bitstream decoder", () => {
  it("parses comments, verifies CRC-16-CCITT, detects chip geometry, and unpacks 512-byte EBR soft-core BRAM", () => {
    const rvFw = buildSyntheticRv32iFirmware({ size: 512 });
    const bin = buildLatticeIce40Bitstream({
      comments: ["Generated by nextpnr-ice40", "target=hx1k"],
      freqrange: "medium",
      warmboot: true,
      nosleep: true,
      ebrBlocks: [{ bank: 0, slot: 2, bytes: rvFw }],
    });
    const parsed = parseFpgaBitstream(bin);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const { metadata, regions, complete } = parsed.value;
    expect(complete).toBe(true);
    expect(metadata.vendor).toBe("lattice");
    expect(metadata.variant).toBe("lattice-ice40-bin");
    expect(metadata.family).toBe("ice40");
    expect(metadata.device_name).toBe("iCE40HX1K/LP1K");
    expect(metadata.comments).toEqual([
      "Generated by nextpnr-ice40",
      "target=hx1k",
    ]);
    expect(metadata.security.crc_status).toBe("valid");
    expect(metadata.boot).toMatchObject({
      freqrange: "medium",
      warmboot: "enabled",
      nosleep: "enabled",
    });
    expect(metadata.frames).toMatchObject({
      clb_frames: 4,
      bram_frames: 8,
      bram_regions_extracted: 1,
      cram_geometry: { width: 332, height: 144 },
      bram_geometry: { width: 64, height: 256 },
    });

    const ebrEntry = regions.find((r) => r.path === "bram/bank0_ebr02.bin");
    expect(ebrEntry).toBeDefined();
    expect(Buffer.from(ebrEntry!.bytes).equals(rvFw)).toBe(true);
    expect(ebrEntry!.formatMetadata.bram).toMatchObject({
      primitive: "ice40-ebr",
      bank: 0,
      slot: 2,
    });
  });

  it("reports invalid CRC-16-CCITT and non-padding trailing payload with unknown coverage", () => {
    const trailing = Buffer.from("ICE40_EXTRA_PAYLOAD");
    const bin = buildLatticeIce40Bitstream({
      cramWidth: 32,
      cramHeight: 8,
      corruptCrc: true,
      trailingBytes: trailing,
    });
    const parsed = parseFpgaBitstream(bin);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.complete).toBe(false);
    expect(parsed.value.metadata.security.crc_status).toBe("invalid");
    expect(parsed.value.metadata.trailing_padding_only).toBe(false);
    const trailingEntry = parsed.value.regions.find(
      (r) => r.path === "trailing/payload.bin",
    );
    expect(Buffer.from(trailingEntry!.bytes).equals(trailing)).toBe(true);
  });

  it("parses IceStorm icemulti MultiBoot headers, primary BRAM, and secondary slot images", () => {
    const rvFw = buildSyntheticRv32iFirmware({ size: 512 });
    const img0 = buildLatticeIce40Bitstream({
      cramWidth: 332,
      cramHeight: 144,
      ebrBlocks: [{ bank: 0, slot: 0, bytes: rvFw }],
    });
    const img1 = buildLatticeIce40Bitstream({
      cramWidth: 332,
      cramHeight: 144,
      cramBank0Pattern: 0x55,
    });
    const multi = buildLatticeIce40MultibootBitstream([img0, img1], {
      coldboot: true,
    });

    const parsed = parseFpgaBitstream(multi);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.complete).toBe(true);
    expect(parsed.value.metadata.device_name).toBe("iCE40HX1K/LP1K");
    expect(parsed.value.metadata.security.crc_status).toBe("valid");
    expect(parsed.value.metadata.boot.iprog_triggered).toBe(true);
    expect(parsed.value.metadata.boot.multiboot_targets).toHaveLength(5);
    expect(parsed.value.metadata.boot.multiboot_targets[0]).toMatchObject({
      start_address: 0x0000a0,
      rs_ts_b: true,
    });

    const ebr = parsed.value.regions.find(
      (r) => r.path === "bram/bank0_ebr00.bin",
    );
    expect(Buffer.from(ebr!.bytes).equals(rvFw)).toBe(true);

    const slot2 = parsed.value.regions.find((r) =>
      r.path.startsWith("multiboot/slot_2_0x"),
    );
    expect(slot2).toBeDefined();
    expect(Buffer.from(slot2!.bytes).equals(img1)).toBe(true);
  });
});
