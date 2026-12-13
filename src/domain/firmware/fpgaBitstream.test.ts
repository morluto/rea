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
  XILINX7_TAGGED_FRAME_BYTES,
  XILINX7_TAGGED_FRAME_HEADER_BYTES,
  XILINX7_UNKNOWN_FAR_FLAG,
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
      family: "unknown",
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
    expect(clbEntry!.bytes.length).toBe(XILINX7_TAGGED_FRAME_BYTES);
    expect(Buffer.from(clbEntry!.bytes.subarray(0, 4)).readUInt32BE(0)).toBe(0);
    expect(Buffer.from(clbEntry!.bytes.subarray(4, 8)).readUInt32BE(0)).toBe(0);
    expect(
      Buffer.from(
        clbEntry!.bytes.subarray(XILINX7_TAGGED_FRAME_HEADER_BYTES),
      ).equals(clb0Patched),
    ).toBe(true);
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

  it("enforces shared expanded_bytes on repeated iCE40 register writes and preserves header-only MultiBoot trailing data", () => {
    // Repeated 0x51 0x00 FREQRANGE commands must trip expanded_bytes before unbounded growth.
    const freqFlood: number[] = [0x7e, 0xaa, 0x99, 0x7e];
    for (let i = 0; i < 200; i++) freqFlood.push(0x51, 0x00);
    freqFlood.push(0x01, 0x06, 0x00);
    const over = parseFpgaBitstream(Buffer.from(freqFlood), 4096);
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.error.kind).toBe("limit");
      expect(over.error.readerLimit?.parameter).toBe(
        "artifact_limits.expanded_bytes",
      );
    }

    // Header-only MultiBoot table pointing past EOF with non-padding trailing bytes exposes trailing/payload.bin.
    const trailing = Buffer.from("STUB_HIDDEN_PAYLOAD");
    const stub = Buffer.concat([
      buildLatticeIce40MultibootBitstream([], {
        externalSlotAddress: 0x080000,
      }),
      Buffer.from([0x00, 0xff]),
      trailing,
    ]);
    // Point every slot outside the file so inFileOffsets is empty.
    for (let slot = 0; slot < 5; slot++) {
      const addrOff = slot * 32 + 9;
      stub[addrOff] = 0x08;
      stub[addrOff + 1] = 0x00;
      stub[addrOff + 2] = 0x00;
    }
    const stubParsed = parseFpgaBitstream(stub);
    expect(stubParsed.ok).toBe(true);
    if (!stubParsed.ok) return;
    expect(stubParsed.value.complete).toBe(false);
    expect(stubParsed.value.metadata.trailing_padding_only).toBe(false);
    expect(stubParsed.value.metadata.trailing_bytes).toBe(trailing.length);
    const trailingEntry = stubParsed.value.regions.find(
      (r) => r.path === "trailing/payload.bin",
    );
    expect(trailingEntry).toBeDefined();
    expect(Buffer.from(trailingEntry!.bytes).equals(trailing)).toBe(true);
  });

  it("omits fabricated zero-filled EBR extraction when iCE40 BRAM rows are incomplete", () => {
    // Only write 64 rows (< 256) of BRAM bank 0 width 16.
    const bytes: number[] = [
      0x7e,
      0xaa,
      0x99,
      0x7e,
      0x51,
      0x00,
      0x01,
      0x05,
      0x62,
      0x00,
      0x0f, // width = 16
      0x72,
      0x00,
      0x40, // height = 64 (< 256!)
      0x82,
      0x00,
      0x00, // offset = 0
      0x11,
      0x00, // bank = 0
      0x01,
      0x03, // BRAM chunk (128 bytes)
    ];
    for (let i = 0; i < 64; i++) bytes.push(0xaa, 0x55);
    bytes.push(0x00, 0x00, 0x01, 0x06, 0x00);

    const parsed = parseFpgaBitstream(Buffer.from(bytes));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.complete).toBe(false);
    expect(parsed.value.metadata.frames.bram_regions_extracted).toBe(0);
    expect(parsed.value.regions.some((r) => r.path.startsWith("bram/"))).toBe(
      false,
    );
    const partial = parsed.value.regions.find(
      (r) => r.path === "frames/bram_bank_0_partial.bin",
    );
    expect(partial).toBeDefined();
    expect(partial!.limitations.length).toBeGreaterThan(0);
  });
});

describe("FPGA bitstream review regressions and independent golden fixtures", () => {
  const pushU32BE = (out: number[], value: number): void => {
    const u = value >>> 0;
    out.push((u >>> 24) & 0xff, (u >>> 16) & 0xff, (u >>> 8) & 0xff, u & 0xff);
  };
  const type1Write = (reg: number, wc: number): number =>
    ((1 << 29) | (2 << 27) | ((reg & 0x3fff) << 13) | (wc & 0x7ff)) >>> 0;
  const type2Write = (wc: number): number =>
    ((2 << 29) | (2 << 27) | (wc & 0x07ff_ffff)) >>> 0;

  it("verifies independent Xilinx 7-Series and Lattice iCE40 literal golden fixtures without production encoders or CRCs", () => {
    // 1) Independent Xilinx 7-Series raw .bin with documented Project X-Ray RAMB18_Y0 bits
    //    and hardcoded UG470 37-bit Castagnoli CRC-32C = 0xF7989A73.
    const xWords: number[] = [
      0xffff_ffff,
      0xaa99_5566,
      0x2000_0000,
      type1Write(0x04, 1),
      0x0000_0007, // RCRC
      type1Write(0x0c, 1),
      0x0362_d093, // XC7A35T IDCODE
      type1Write(0x01, 1),
      0x0080_0000, // FAR = blockType 1, half 0, row 0, col 0, minor 0
      type1Write(0x04, 1),
      0x0000_0001, // WCFG
      type1Write(0x02, 0),
      type2Write(128 * 101),
    ];
    for (let f = 0; f < 128; f++) {
      for (let w = 0; w < 101; w++) {
        let word = 0;
        if (f === 0 && w === 0) word = 0x0001_0101; // INIT_00[0]=00_00, INIT_00[1]=00_16, INIT_00[8]=00_08
        else if (f === 0 && w === 2) word = 0x0001_0001; // INITP_00[0]=00_64, INIT_00[4]=00_80
        else if (f === 0 && w === 3) word = 0x0001_0000; // INIT_00[6]=00_112
        else if (f === 1 && w === 0) word = 0x0000_0001; // INIT_00[128]=01_00
        xWords.push(word);
      }
    }
    xWords.push(
      type1Write(0x00, 1),
      0xf798_9a73, // Independent UG470 golden CRC-32C
      type1Write(0x04, 1),
      0x0000_000d, // DESYNC
      0x2000_0000,
    );
    const xBuf: number[] = [];
    for (const w of xWords) pushU32BE(xBuf, w);

    const xParsed = parseFpgaBitstream(Buffer.from(xBuf));
    expect(xParsed.ok).toBe(true);
    if (!xParsed.ok) return;
    expect(xParsed.value.complete).toBe(true);
    expect(xParsed.value.metadata.security.crc_status).toBe("valid");
    expect(xParsed.value.metadata.device_name).toBe("XC7A35T");
    const xBram = xParsed.value.regions.find(
      (r) => r.path === "bram/bt1_top_r00_c000_t00_y0.bin",
    );
    expect(xBram).toBeDefined();
    expect(xBram!.bytes[0]).toBe(0x53); // bits 0,1,4,6
    expect(xBram!.bytes[1]).toBe(0x01); // bit 8
    expect(xBram!.bytes[16]).toBe(0x01); // bit 128
    expect(xBram!.formatMetadata.has_parity_bits).toBe(true);
    expect(xBram!.formatMetadata.parity_sha256).toBe(
      "d577b6dfa736657f93c3223b466c256c988d5eb5f02cc27ad47f92c1406f7dd2",
    );

    // 2) Independent Lattice iCE40 raw .bin with hardcoded CRC-16-CCITT = 0xB09F.
    const rawBram = new Uint8Array(512);
    rawBram[0] = 0x34;
    rawBram[1] = 0x12; // row 0 -> LE [0x12, 0x34]
    rawBram[2] = 0x78;
    rawBram[3] = 0x56; // row 1 -> LE [0x56, 0x78]
    rawBram[510] = 0xef;
    rawBram[511] = 0xbe; // row 255 -> LE [0xBE, 0xEF]
    const iBytes = Buffer.from([
      0x7e,
      0xaa,
      0x99,
      0x7e,
      0x51,
      0x00,
      0x01,
      0x05,
      0x92,
      0x00,
      0x20,
      0x62,
      0x00,
      0x0f,
      0x72,
      0x01,
      0x00,
      0x82,
      0x00,
      0x00,
      0x11,
      0x00,
      0x01,
      0x03,
      ...rawBram,
      0x00,
      0x00,
      0x22,
      0xb0,
      0x9f, // Independent CRC-16-CCITT
      0x01,
      0x06,
      0x00,
    ]);
    const iParsed = parseFpgaBitstream(iBytes);
    expect(iParsed.ok).toBe(true);
    if (!iParsed.ok) return;
    expect(iParsed.value.complete).toBe(true);
    expect(iParsed.value.metadata.security.crc_status).toBe("valid");
    const iBram = iParsed.value.regions.find(
      (r) => r.path === "bram/bank0_ebr00.bin",
    );
    expect(iBram).toBeDefined();
    expect(Array.from(iBram!.bytes.subarray(0, 4))).toEqual([
      0x12, 0x34, 0x56, 0x78,
    ]);
    expect(Array.from(iBram!.bytes.subarray(510, 512))).toEqual([0xbe, 0xef]);
  });

  it("handles Xilinx BRAM DEBUGBITSTREAM LOUT, MFWR after flush frame, FAR relocation, CFG_CLB/other frames, partial BRAM, unknown IDCODE, and .bit/.bin config parity", () => {
    // 1) BRAM DEBUGBITSTREAM LOUT preserves all 128 minor frames without overwriting minor 0.
    const bramFrames = Array.from(
      { length: XILINX7_BRAM_MINOR_FRAMES },
      () => new Uint8Array(XILINX7_FRAME_BYTES),
    );
    const expectedBram = Buffer.alloc(XILINX7_RAMB18_DATA_BYTES);
    for (let i = 0; i < expectedBram.length; i++)
      expectedBram[i] = (i * 19 + 5) & 0xff;
    encodeXilinx7Ramb18IntoFrames(bramFrames, 0, 0, expectedBram);
    const dbgBramWords: number[] = [
      0xffff_ffff,
      0xaa99_5566,
      type1Write(0x0c, 1),
      0x0362_d093,
      type1Write(0x01, 1),
      encodeXilinx7Far({ blockType: 1, half: 0, row: 0, column: 0, minor: 0 }),
      type1Write(0x04, 1),
      0x0000_0001, // WCFG
    ];
    for (let m = 0; m < XILINX7_BRAM_MINOR_FRAMES; m++) {
      dbgBramWords.push(type1Write(0x02, 101));
      for (let w = 0; w < 101; w++) {
        dbgBramWords.push(Buffer.from(bramFrames[m]!).readUInt32BE(w * 4));
      }
      dbgBramWords.push(
        type1Write(0x08, 1),
        encodeXilinx7Far({
          blockType: 1,
          half: 0,
          row: 0,
          column: 0,
          minor: m,
        }),
      );
    }
    dbgBramWords.push(type1Write(0x04, 1), 0x0000_000d, 0x2000_0000);
    const dbgBramBuf: number[] = [];
    for (const w of dbgBramWords) pushU32BE(dbgBramBuf, w);
    const dbgBramParsed = parseFpgaBitstream(Buffer.from(dbgBramBuf));
    expect(dbgBramParsed.ok).toBe(true);
    if (!dbgBramParsed.ok) return;
    expect(dbgBramParsed.value.metadata.frames.duplicate_far_overwrites).toBe(
      0,
    );
    const dbgBramEntry = dbgBramParsed.value.regions.find(
      (r) => r.path === "bram/bt1_top_r00_c000_t00_y0.bin",
    );
    expect(dbgBramEntry).toBeDefined();
    expect(Buffer.from(dbgBramEntry!.bytes).equals(expectedBram)).toBe(true);

    // 2) MFWR after multi-frame FDRI ending with an all-zero flush frame replicates the real data frame, not zeros.
    const realFrame = Buffer.alloc(XILINX7_FRAME_BYTES, 0x5a);
    const zeroFlush = Buffer.alloc(XILINX7_FRAME_BYTES, 0x00);
    const targetFar = encodeXilinx7Far({
      blockType: 0,
      half: 0,
      row: 0,
      column: 3,
      minor: 0,
    });
    const mfwFlushParsed = parseFpgaBitstream(
      buildXilinx7Bitstream({
        clbFrames: [realFrame, zeroFlush],
        mfwCopyToFar: targetFar,
      }),
    );
    expect(mfwFlushParsed.ok).toBe(true);
    if (!mfwFlushParsed.ok) return;
    const mfwClb = mfwFlushParsed.value.regions.find(
      (r) => r.path === "frames/clb_logic.bin",
    );
    expect(mfwClb!.bytes.length).toBe(2 * XILINX7_TAGGED_FRAME_BYTES);
    expect(
      Buffer.from(
        mfwClb!.bytes.subarray(
          XILINX7_TAGGED_FRAME_BYTES,
          XILINX7_TAGGED_FRAME_BYTES + 4,
        ),
      ).readUInt32BE(0),
    ).toBe(targetFar);
    expect(
      Buffer.from(
        mfwClb!.bytes.subarray(
          XILINX7_TAGGED_FRAME_BYTES + 4,
          XILINX7_TAGGED_FRAME_BYTES + XILINX7_TAGGED_FRAME_HEADER_BYTES,
        ),
      ).readUInt32BE(0),
    ).toBe(0);
    expect(
      Buffer.from(
        mfwClb!.bytes.subarray(
          XILINX7_TAGGED_FRAME_BYTES + XILINX7_TAGGED_FRAME_HEADER_BYTES,
        ),
      ).equals(realFrame),
    ).toBe(true);

    // 3) Moving identical CLB bytes to another FAR changes frames/clb_logic.bin.
    const makeSingleClbAt = (farWord: number): Buffer => {
      const ws: number[] = [
        0xffff_ffff,
        0xaa99_5566,
        type1Write(0x0c, 1),
        0x0362_d093,
        type1Write(0x01, 1),
        farWord,
        type1Write(0x04, 1),
        0x0000_0001,
        type1Write(0x02, 101),
      ];
      for (let w = 0; w < 101; w++) ws.push(0x1234_5678);
      ws.push(type1Write(0x04, 1), 0x0000_000d, 0x2000_0000);
      const out: number[] = [];
      for (const w of ws) pushU32BE(out, w);
      return Buffer.from(out);
    };
    const clbAt0 = parseFpgaBitstream(
      makeSingleClbAt(
        encodeXilinx7Far({
          blockType: 0,
          half: 0,
          row: 0,
          column: 0,
          minor: 0,
        }),
      ),
    );
    const clbAt5 = parseFpgaBitstream(
      makeSingleClbAt(
        encodeXilinx7Far({
          blockType: 0,
          half: 0,
          row: 0,
          column: 5,
          minor: 0,
        }),
      ),
    );
    expect(clbAt0.ok && clbAt5.ok).toBe(true);
    if (clbAt0.ok && clbAt5.ok) {
      const b0 = clbAt0.value.regions.find(
        (r) => r.path === "frames/clb_logic.bin",
      )!.bytes;
      const b5 = clbAt5.value.regions.find(
        (r) => r.path === "frames/clb_logic.bin",
      )!.bytes;
      expect(Buffer.from(b0).equals(Buffer.from(b5))).toBe(false);
    }

    // 4) CFG_CLB (blockType 2) and other blockType (3) frames are preserved as address-tagged entries.
    const cfgAndOtherWords: number[] = [
      0xffff_ffff,
      0xaa99_5566,
      type1Write(0x0c, 1),
      0x0362_d093,
      type1Write(0x01, 1),
      encodeXilinx7Far({ blockType: 2, half: 0, row: 0, column: 1, minor: 0 }),
      type1Write(0x04, 1),
      0x0000_0001,
      type1Write(0x02, 101),
      ...Array<number>(101).fill(0xaaaa_bbbb),
      type1Write(0x01, 1),
      encodeXilinx7Far({ blockType: 3, half: 0, row: 0, column: 2, minor: 0 }),
      type1Write(0x02, 101),
      ...Array<number>(101).fill(0xcccc_dddd),
      type1Write(0x04, 1),
      0x0000_000d,
      0x2000_0000,
    ];
    const cfgOtherBuf: number[] = [];
    for (const w of cfgAndOtherWords) pushU32BE(cfgOtherBuf, w);
    const cfgOtherParsed = parseFpgaBitstream(Buffer.from(cfgOtherBuf));
    expect(cfgOtherParsed.ok).toBe(true);
    if (!cfgOtherParsed.ok) return;
    expect(
      cfgOtherParsed.value.regions.find((r) => r.path === "frames/cfg_clb.bin")
        ?.bytes.length,
    ).toBe(XILINX7_TAGGED_FRAME_BYTES);
    expect(
      cfgOtherParsed.value.regions.find(
        (r) => r.path === "frames/other_frames.bin",
      )?.bytes.length,
    ).toBe(XILINX7_TAGGED_FRAME_BYTES);

    // 5) Partial Xilinx BRAM column (only 64/128 minors) omits fabricated RAMB18 extraction and keeps raw frames.
    const partialBramWords: number[] = [
      0xffff_ffff,
      0xaa99_5566,
      type1Write(0x0c, 1),
      0x0362_d093,
      type1Write(0x01, 1),
      encodeXilinx7Far({ blockType: 1, half: 0, row: 0, column: 0, minor: 0 }),
      type1Write(0x04, 1),
      0x0000_0001,
      type1Write(0x02, 0),
      type2Write(64 * 101),
      ...Array<number>(64 * 101).fill(0x1111_2222),
      type1Write(0x04, 1),
      0x0000_000d,
      0x2000_0000,
    ];
    const partialBramBuf: number[] = [];
    for (const w of partialBramWords) pushU32BE(partialBramBuf, w);
    const partialBramParsed = parseFpgaBitstream(Buffer.from(partialBramBuf));
    expect(partialBramParsed.ok).toBe(true);
    if (!partialBramParsed.ok) return;
    expect(partialBramParsed.value.complete).toBe(false);
    expect(partialBramParsed.value.metadata.frames.bram_regions_extracted).toBe(
      0,
    );
    expect(
      partialBramParsed.value.regions.some((r) => r.path.startsWith("bram/")),
    ).toBe(false);
    const partialEntry = partialBramParsed.value.regions.find(
      (r) => r.path === "frames/bram_partial_bt1_top_r00_c000.bin",
    );
    expect(partialEntry?.bytes.length).toBe(64 * XILINX7_TAGGED_FRAME_BYTES);

    // 6) Unlisted Xilinx IDCODE (e.g. UltraScale 0x04A62093) stays unknown and skips 7-Series frame/BRAM decoding.
    const unknownChip = parseFpgaBitstream(
      buildXilinx7Bitstream({
        idcode: 0x04a6_2093,
        clbFrames: [realFrame],
        brams: [{ tileIndex: 0, yIndex: 0, data: expectedBram }],
      }),
    );
    expect(unknownChip.ok).toBe(true);
    if (!unknownChip.ok) return;
    expect(unknownChip.value.complete).toBe(false);
    expect(unknownChip.value.metadata.family).toBe("unknown");
    expect(unknownChip.value.metadata.device_name).toBeNull();
    expect(unknownChip.value.metadata.frames.frame_bytes).toBeNull();
    expect(unknownChip.value.metadata.frames.bram_regions_extracted).toBe(0);
    expect(unknownChip.value.regions.map((r) => r.path)).toEqual([
      "config/registers.json",
    ]);

    // 7) Wrapping identical packets in .bit vs raw .bin produces byte-identical config/registers.json.
    const bitImg = parseFpgaBitstream(
      buildXilinx7Bitstream({ container: "bit", cor0: 0x0000_3fe5 }),
    );
    const binImg = parseFpgaBitstream(
      buildXilinx7Bitstream({ container: "bin", cor0: 0x0000_3fe5 }),
    );
    expect(bitImg.ok && binImg.ok).toBe(true);
    if (bitImg.ok && binImg.ok) {
      const bitCfg = bitImg.value.regions.find(
        (r) => r.path === "config/registers.json",
      )!.bytes;
      const binCfg = binImg.value.regions.find(
        (r) => r.path === "config/registers.json",
      )!.bytes;
      expect(Buffer.from(bitCfg).equals(Buffer.from(binCfg))).toBe(true);
    }

    // 8) Split 1-frame FDRI writes without LOUT preserve all frames and mark unknown addresses explicitly.
    const anchorClbFar = encodeXilinx7Far({
      blockType: 0,
      half: 0,
      row: 0,
      column: 4,
      minor: 0,
    });
    const buildSplitClbStream = (frame0Fill: number): Buffer => {
      const ws: number[] = [
        0xffff_ffff,
        0xaa99_5566,
        type1Write(0x0c, 1),
        0x0362_d093,
        type1Write(0x01, 1),
        anchorClbFar,
        type1Write(0x04, 1),
        0x0000_0001,
        type1Write(0x02, 101),
        ...Array<number>(101).fill(frame0Fill),
        type1Write(0x02, 101),
        ...Array<number>(101).fill(0x2222_2222),
        type1Write(0x02, 101),
        ...Array<number>(101).fill(0x3333_3333),
        type1Write(0x04, 1),
        0x0000_000d,
        0x2000_0000,
      ];
      const out: number[] = [];
      for (const w of ws) pushU32BE(out, w);
      return Buffer.from(out);
    };
    const splitA = parseFpgaBitstream(buildSplitClbStream(0x1111_1111));
    const splitB = parseFpgaBitstream(buildSplitClbStream(0x9999_9999));
    expect(splitA.ok && splitB.ok).toBe(true);
    if (splitA.ok && splitB.ok) {
      expect(splitA.value.complete).toBe(false);
      expect(splitA.value.metadata.frames.duplicate_far_overwrites).toBe(0);
      const clbA = splitA.value.regions.find(
        (r) => r.path === "frames/clb_logic.bin",
      )!;
      const clbB = splitB.value.regions.find(
        (r) => r.path === "frames/clb_logic.bin",
      )!;
      expect(clbA.bytes.length).toBe(3 * XILINX7_TAGGED_FRAME_BYTES);
      expect(clbA.limitations.length).toBeGreaterThan(0);
      expect(
        splitA.value.limitations.some((l) =>
          l.includes("unknown hardware FAR"),
        ),
      ).toBe(true);
      // Record 0 has exact FAR and seq=0; records 1 and 2 set XILINX7_UNKNOWN_FAR_FLAG with distinct seq 1 and 2.
      const bufA = Buffer.from(clbA.bytes);
      expect(bufA.readUInt32BE(0)).toBe(anchorClbFar);
      expect(bufA.readUInt32BE(4)).toBe(0);
      expect(bufA.readUInt32BE(XILINX7_TAGGED_FRAME_BYTES)).toBe(
        (XILINX7_UNKNOWN_FAR_FLAG | anchorClbFar) >>> 0,
      );
      expect(bufA.readUInt32BE(XILINX7_TAGGED_FRAME_BYTES + 4)).toBe(1);
      expect(bufA.readUInt32BE(2 * XILINX7_TAGGED_FRAME_BYTES)).toBe(
        (XILINX7_UNKNOWN_FAR_FLAG | anchorClbFar) >>> 0,
      );
      expect(bufA.readUInt32BE(2 * XILINX7_TAGGED_FRAME_BYTES + 4)).toBe(2);
      // Modifying frame 0 changes the extracted bytes (frame 0 was NOT overwritten by frames 1/2).
      expect(bufA.equals(Buffer.from(clbB.bytes))).toBe(false);
    }

    // 9) Split 1-frame BRAM writes without LOUT route unknown-FAR continuations to frames/bram_unaddressed.bin.
    const anchorBramFar = encodeXilinx7Far({
      blockType: 1,
      half: 0,
      row: 0,
      column: 2,
      minor: 0,
    });
    const splitBramWords: number[] = [
      0xffff_ffff,
      0xaa99_5566,
      type1Write(0x0c, 1),
      0x0362_d093,
      type1Write(0x01, 1),
      anchorBramFar,
      type1Write(0x04, 1),
      0x0000_0001,
      type1Write(0x02, 101),
      ...Array<number>(101).fill(0xaaaa_1111),
      type1Write(0x02, 101),
      ...Array<number>(101).fill(0xbbbb_2222),
      type1Write(0x04, 1),
      0x0000_000d,
      0x2000_0000,
    ];
    const splitBramBuf: number[] = [];
    for (const w of splitBramWords) pushU32BE(splitBramBuf, w);
    const splitBramParsed = parseFpgaBitstream(Buffer.from(splitBramBuf));
    expect(splitBramParsed.ok).toBe(true);
    if (splitBramParsed.ok) {
      expect(splitBramParsed.value.complete).toBe(false);
      expect(
        splitBramParsed.value.regions.find(
          (r) => r.path === "frames/bram_partial_bt1_top_r00_c002.bin",
        )?.bytes.length,
      ).toBe(XILINX7_TAGGED_FRAME_BYTES);
      const unaddrBram = splitBramParsed.value.regions.find(
        (r) => r.path === "frames/bram_unaddressed.bin",
      );
      expect(unaddrBram?.bytes.length).toBe(XILINX7_TAGGED_FRAME_BYTES);
      expect(Buffer.from(unaddrBram!.bytes).readUInt32BE(0)).toBe(
        (XILINX7_UNKNOWN_FAR_FLAG | anchorBramFar) >>> 0,
      );
      expect(Buffer.from(unaddrBram!.bytes).readUInt32BE(4)).toBe(1);
    }

    // 10) Bulk CLB FDRI beyond minor 127 flags frames 128+ with XILINX7_UNKNOWN_FAR_FLAG, distinct seqs, and a limitation.
    const bulkClbWords: number[] = [
      0xffff_ffff,
      0xaa99_5566,
      type1Write(0x0c, 1),
      0x0362_d093,
      type1Write(0x01, 1),
      0x0000_0000,
      type1Write(0x04, 1),
      0x0000_0001,
      type1Write(0x02, 0),
      type2Write(130 * 101),
    ];
    for (let f = 0; f < 130; f++) {
      for (let w = 0; w < 101; w++) bulkClbWords.push((f + 1) >>> 0);
    }
    bulkClbWords.push(type1Write(0x04, 1), 0x0000_000d, 0x2000_0000);
    const bulkClbBuf: number[] = [];
    for (const w of bulkClbWords) pushU32BE(bulkClbBuf, w);
    const bulkParsed = parseFpgaBitstream(Buffer.from(bulkClbBuf));
    expect(bulkParsed.ok).toBe(true);
    if (bulkParsed.ok) {
      expect(bulkParsed.value.complete).toBe(false);
      const bulkClb = bulkParsed.value.regions.find(
        (r) => r.path === "frames/clb_logic.bin",
      )!;
      expect(bulkClb.bytes.length).toBe(130 * XILINX7_TAGGED_FRAME_BYTES);
      expect(bulkClb.limitations.length).toBeGreaterThan(0);
      const buf = Buffer.from(bulkClb.bytes);
      // Frames 0..127 are exact FARs sorted before unknown-FAR frames (sortFar=0, sortSeq=1..2).
      expect(buf.readUInt32BE(0)).toBe(0);
      expect(buf.readUInt32BE(4)).toBe(0);
      expect(buf.readUInt32BE(XILINX7_TAGGED_FRAME_BYTES)).toBe(
        (XILINX7_UNKNOWN_FAR_FLAG | 0) >>> 0,
      );
      expect(buf.readUInt32BE(XILINX7_TAGGED_FRAME_BYTES + 4)).toBe(1);
      expect(buf.readUInt32BE(2 * XILINX7_TAGGED_FRAME_BYTES)).toBe(
        (XILINX7_UNKNOWN_FAR_FLAG | 0) >>> 0,
      );
      expect(buf.readUInt32BE(2 * XILINX7_TAGGED_FRAME_BYTES + 4)).toBe(2);
      expect(buf.readUInt32BE(3 * XILINX7_TAGGED_FRAME_BYTES)).toBe(1);
      expect(buf.readUInt32BE(3 * XILINX7_TAGGED_FRAME_BYTES + 4)).toBe(0);
    }
  });
});
