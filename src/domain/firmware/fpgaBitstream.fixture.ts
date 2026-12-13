import {
  ICE40_SYNC_WORD,
  XILINX_BIT_HEADER_MAGIC,
  XILINX_SYNC_WORD,
  bitReverseByte,
} from "./fpgaBitstreamRecognition.js";
import { packIce40EbrSlot, updateIce40Crc16 } from "./latticeIce40Bitstream.js";
import {
  XILINX7_BRAM_MINOR_FRAMES,
  XILINX7_FRAME_BYTES,
  encodeXilinx7Far,
  encodeXilinx7Ramb18IntoFrames,
  updateXilinx7Crc32c,
} from "./xilinx7Bitstream.js";

const pushU16BE = (out: number[], value: number): void => {
  out.push((value >>> 8) & 0xff, value & 0xff);
};

const pushU32BE = (out: number[], value: number): void => {
  out.push(
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  );
};

const type1Write = (regAddr: number, wordCount: number): number =>
  ((1 << 29) | (2 << 27) | ((regAddr & 0x3fff) << 13) | (wordCount & 0x7ff)) >>>
  0;

const type2Write = (wordCount: number): number =>
  ((2 << 29) | (2 << 27) | (wordCount & 0x07ff_ffff)) >>> 0;

/**
 * Build a genuine RV32I (RISC-V little-endian) soft-core firmware image with
 * function prologues/epilogues, MMIO register loads/stores (0x10000000 UART,
 * 0x10010000 GPIO), branch loops, and an embedded banner string.
 */
export const buildSyntheticRv32iFirmware = (options?: {
  readonly size?: number;
  readonly patchImmediate?: number;
  readonly banner?: string;
}): Buffer => {
  const size = options?.size ?? 2048;
  const imm = (options?.patchImmediate ?? 0x41) & 0xfff;
  const buf = Buffer.alloc(size);

  const rvAddi = (rd: number, rs1: number, imm12: number): number =>
    (((imm12 & 0xfff) << 20) |
      ((rs1 & 0x1f) << 15) |
      ((rd & 0x1f) << 7) |
      0x13) >>>
    0;
  const rvLui = (rd: number, imm20: number): number =>
    (((imm20 & 0xf_ffff) << 12) | ((rd & 0x1f) << 7) | 0x37) >>> 0;
  const rvSw = (rs2: number, rs1: number, imm12: number): number =>
    ((((imm12 >>> 5) & 0x7f) << 25) |
      ((rs2 & 0x1f) << 20) |
      ((rs1 & 0x1f) << 15) |
      (2 << 12) |
      ((imm12 & 0x1f) << 7) |
      0x23) >>>
    0;
  const rvLw = (rd: number, rs1: number, imm12: number): number =>
    (((imm12 & 0xfff) << 20) |
      ((rs1 & 0x1f) << 15) |
      (2 << 12) |
      ((rd & 0x1f) << 7) |
      0x03) >>>
    0;

  // Repeat structured RV32I functions so both 512-byte iCE40 EBRs and 2048-byte
  // Xilinx RAMB18 images carry rich, unambiguous RV32I instruction density.
  const block: number[] = [
    // Function 1: uart_write_banner (prologue, MMIO writes to 0x10000000, epilogue)
    rvAddi(2, 2, -16), // addi sp, sp, -16
    rvSw(1, 2, 12), // sw ra, 12(sp)
    rvSw(8, 2, 8), // sw s0, 8(sp)
    rvAddi(8, 2, 16), // addi s0, sp, 16
    rvLui(11, 0x40000), // lui a1, 0x40000 (UART base 0x40000000)
    rvAddi(10, 0, imm), // addi a0, zero, imm ('A' or patched byte)
    rvSw(10, 11, 0), // sw a0, 0(a1) (UART TXDATA)
    rvLw(5, 11, 8), // lw t0, 8(a1) (UART STATUS)
    rvSw(5, 11, 4), // sw t0, 4(a1) (UART CTRL)
    rvLui(12, 0x40010), // lui a2, 0x40010 (GPIO base 0x40010000)
    rvAddi(13, 0, 1), // addi a3, zero, 1
    rvSw(13, 12, 0), // sw a3, 0(a2) (GPIO OUT)
    rvLw(14, 12, 4), // lw a4, 4(a2) (GPIO IN)
    rvSw(14, 12, 8), // sw a4, 8(a2) (GPIO DIR)
    rvLw(1, 2, 12), // lw ra, 12(sp)
    rvLw(8, 2, 8), // lw s0, 8(sp)
    rvAddi(2, 2, 16), // addi sp, sp, 16
    0x0000_8067, // jalr zero, 0(ra) (ret)
  ];

  const bannerText = options?.banner ?? "FPGA-RV32I-BOOT\0";
  const bannerBytes = Buffer.from(bannerText, "utf8");
  const codeLimit = Math.max(0, size - Math.max(32, bannerBytes.length));

  let offset = 0;
  let idx = 0;
  while (offset + 4 <= codeLimit) {
    const insn = block[idx % block.length]!;
    buf[offset] = insn & 0xff;
    buf[offset + 1] = (insn >>> 8) & 0xff;
    buf[offset + 2] = (insn >>> 16) & 0xff;
    buf[offset + 3] = (insn >>> 24) & 0xff;
    offset += 4;
    idx += 1;
  }

  bannerBytes.copy(buf, size - bannerBytes.length);
  return buf;
};

export interface Xilinx7BramFixtureSpec {
  readonly half?: 0 | 1;
  readonly row?: number;
  readonly column?: number;
  readonly tileIndex?: number;
  readonly yIndex?: 0 | 1;
  readonly data: Uint8Array;
  readonly parity?: Uint8Array;
  /** Optional second write to minor frame 0 to trigger duplicate FAR overwrite detection. */
  readonly overwriteFrame0?: boolean;
}

export interface Xilinx7BitstreamFixtureOptions {
  readonly container?: "bit" | "bin";
  readonly bitSwapped?: boolean;
  readonly designName?: string;
  readonly partName?: string;
  readonly buildDate?: string;
  readonly buildTime?: string;
  readonly idcode?: number;
  readonly ctl0?: number;
  readonly mask?: number;
  readonly cor0?: number;
  readonly cor1?: number;
  readonly cbcIv?: Uint8Array;
  readonly wbstar?: number;
  readonly triggerIprog?: boolean;
  readonly clbFrames?: readonly Uint8Array[];
  readonly duplicateClbFrame0?: Uint8Array;
  readonly brams?: readonly Xilinx7BramFixtureSpec[];
  readonly encryptedFdriBytes?: Uint8Array;
  readonly includeDesync?: boolean;
  readonly includeCrc?: boolean;
  readonly corruptCrc?: boolean;
  /** Emit an additional MFW-compressed copy of CLB frame 0 at the given FAR. */
  readonly mfwCopyToFar?: number;
  /** Emit CLB frames in Vivado DEBUGBITSTREAM style (per-frame 101-word FDRI + LOUT FAR). */
  readonly debugLoutStyle?: boolean;
  readonly trailingBytes?: Uint8Array;
  readonly appendAfterBitPayload?: Uint8Array;
}

/** Synthesize a spec-compliant Xilinx 7-Series `.bit` or `.bin` bitstream fixture. */
export const buildXilinx7Bitstream = (
  options: Xilinx7BitstreamFixtureOptions = {},
): Buffer => {
  const words: number[] = [];
  let runningCrc = 0;
  const pushWriteWord = (regAddr: number, word: number): void => {
    const u = word >>> 0;
    words.push(u);
    if (regAddr !== 0x08 && regAddr !== 0x00) {
      runningCrc = updateXilinx7Crc32c(runningCrc, regAddr, u);
      if (regAddr === 0x04 && (u & 0x1f) === 0x07) runningCrc = 0; // RCRC
    }
  };
  const writeReg1 = (regAddr: number, word: number): void => {
    words.push(type1Write(regAddr, 1));
    pushWriteWord(regAddr, word);
  };

  // Leading dummy words + bus-width auto-detect + sync word.
  words.push(
    0xffff_ffff,
    0xffff_ffff,
    0x0000_00bb,
    0x1122_0044,
    0xffff_ffff,
    XILINX_SYNC_WORD,
  );
  // NOP
  words.push(0x2000_0000);
  // CMD = RCRC (7)
  writeReg1(0x04, 0x0000_0007);
  // IDCODE (default XC7A35T = 0x0362D093)
  writeReg1(0x0c, options.idcode ?? 0x0362_d093);

  if (options.cor0 !== undefined) writeReg1(0x09, options.cor0);
  if (options.cor1 !== undefined) writeReg1(0x0e, options.cor1);
  if (options.wbstar !== undefined) writeReg1(0x10, options.wbstar);
  if (options.triggerIprog) writeReg1(0x04, 0x0000_000f); // IPROG
  if (options.mask !== undefined) writeReg1(0x06, options.mask);
  if (options.ctl0 !== undefined) writeReg1(0x05, options.ctl0);
  if (options.cbcIv !== undefined) {
    const ivWords = Math.ceil(options.cbcIv.length / 4);
    words.push(type1Write(0x0b, ivWords));
    for (let i = 0; i < ivWords; i++) {
      const b0 = options.cbcIv[i * 4] ?? 0;
      const b1 = options.cbcIv[i * 4 + 1] ?? 0;
      const b2 = options.cbcIv[i * 4 + 2] ?? 0;
      const b3 = options.cbcIv[i * 4 + 3] ?? 0;
      pushWriteWord(0x0b, (b0 << 24) | (b1 << 16) | (b2 << 8) | b3);
    }
  }

  const pushFrameWords = (frameBytes: Uint8Array): void => {
    for (let i = 0; i < XILINX7_FRAME_BYTES; i += 4) {
      pushWriteWord(
        0x02,
        ((frameBytes[i] ?? 0) << 24) |
          ((frameBytes[i + 1] ?? 0) << 16) |
          ((frameBytes[i + 2] ?? 0) << 8) |
          (frameBytes[i + 3] ?? 0),
      );
    }
  };

  if (options.encryptedFdriBytes !== undefined) {
    const wordCount = Math.ceil(options.encryptedFdriBytes.length / 4);
    writeReg1(0x04, 0x0000_0001); // WCFG
    words.push(type1Write(0x02, 0), type2Write(wordCount));
    for (let i = 0; i < wordCount; i++) {
      const b0 = options.encryptedFdriBytes[i * 4] ?? 0;
      const b1 = options.encryptedFdriBytes[i * 4 + 1] ?? 0;
      const b2 = options.encryptedFdriBytes[i * 4 + 2] ?? 0;
      const b3 = options.encryptedFdriBytes[i * 4 + 3] ?? 0;
      pushWriteWord(0x02, (b0 << 24) | (b1 << 16) | (b2 << 8) | b3);
    }
  } else {
    // Plaintext CLB frames (Block Type 0).
    if (options.clbFrames !== undefined && options.clbFrames.length > 0) {
      const clbFar = encodeXilinx7Far({
        blockType: 0,
        half: 0,
        row: 0,
        column: 0,
        minor: 0,
      });
      writeReg1(0x01, clbFar);
      writeReg1(0x04, 0x0000_0001); // WCFG
      if (options.debugLoutStyle) {
        for (let i = 0; i < options.clbFrames.length; i++) {
          words.push(type1Write(0x02, 101));
          pushFrameWords(options.clbFrames[i]!);
          writeReg1(0x08, clbFar + i); // LOUT carries exact FAR
        }
      } else {
        words.push(
          type1Write(0x02, 0),
          type2Write(options.clbFrames.length * 101),
        );
        for (const frame of options.clbFrames) pushFrameWords(frame);
      }
      if (options.mfwCopyToFar !== undefined) {
        writeReg1(0x04, 0x0000_0002); // MFW
        writeReg1(0x01, options.mfwCopyToFar);
        words.push(type1Write(0x0a, 2));
        pushWriteWord(0x0a, 0);
        pushWriteWord(0x0a, 0);
      }
      if (options.duplicateClbFrame0 !== undefined) {
        writeReg1(0x04, 0x0000_0001); // WCFG
        writeReg1(0x01, clbFar);
        words.push(type1Write(0x02, 0), type2Write(101));
        pushFrameWords(options.duplicateClbFrame0);
      }
    }

    // Plaintext BRAM columns (Block Type 1).
    if (options.brams !== undefined && options.brams.length > 0) {
      const byColumn = new Map<
        string,
        {
          readonly half: 0 | 1;
          readonly row: number;
          readonly column: number;
          readonly frames: Uint8Array[];
          overwriteFrame0: boolean;
        }
      >();
      for (const spec of options.brams) {
        const half = spec.half ?? 0;
        const row = spec.row ?? 0;
        const column = spec.column ?? 0;
        const key = `${String(half)}:${String(row)}:${String(column)}`;
        let col = byColumn.get(key);
        if (col === undefined) {
          col = {
            half,
            row,
            column,
            frames: Array.from(
              { length: XILINX7_BRAM_MINOR_FRAMES },
              () => new Uint8Array(XILINX7_FRAME_BYTES),
            ),
            overwriteFrame0: false,
          };
          byColumn.set(key, col);
        }
        encodeXilinx7Ramb18IntoFrames(
          col.frames,
          spec.tileIndex ?? 0,
          spec.yIndex ?? 0,
          spec.data,
          spec.parity,
        );
        if (spec.overwriteFrame0) col.overwriteFrame0 = true;
      }

      for (const col of byColumn.values()) {
        const bramFar = encodeXilinx7Far({
          blockType: 1,
          half: col.half,
          row: col.row,
          column: col.column,
          minor: 0,
        });
        writeReg1(0x01, bramFar);
        writeReg1(0x04, 0x0000_0001); // WCFG
        words.push(
          type1Write(0x02, 0),
          type2Write((XILINX7_BRAM_MINOR_FRAMES + 2) * 101),
        );
        for (const frame of col.frames) pushFrameWords(frame);
        pushFrameWords(new Uint8Array(XILINX7_FRAME_BYTES));
        pushFrameWords(new Uint8Array(XILINX7_FRAME_BYTES));
        if (col.overwriteFrame0) {
          writeReg1(0x01, bramFar);
          words.push(type1Write(0x02, 0), type2Write(101));
          pushFrameWords(col.frames[0]!);
        }
      }
    }
  }

  if (options.includeCrc !== false) {
    const crcToWrite = options.corruptCrc ? runningCrc ^ 0xff : runningCrc;
    writeReg1(0x00, crcToWrite);
    runningCrc = 0;
  }
  if (options.includeDesync !== false) {
    writeReg1(0x04, 0x0000_000d); // DESYNC
    words.push(0x2000_0000, 0x2000_0000);
  }

  const streamBytes: number[] = [];
  for (const w of words) pushU32BE(streamBytes, w);
  if (options.bitSwapped) {
    for (let i = 0; i < streamBytes.length; i++) {
      streamBytes[i] = bitReverseByte(streamBytes[i]!);
    }
  }
  if (options.trailingBytes !== undefined) {
    for (const b of options.trailingBytes) streamBytes.push(b);
  }

  const payloadBuf = Buffer.from(streamBytes);
  if ((options.container ?? "bit") === "bin") {
    return payloadBuf;
  }

  const headerBytes: number[] = [...XILINX_BIT_HEADER_MAGIC];
  const pushField = (key: string, text: string): void => {
    const encoded = Buffer.from(`${text}\0`, "utf8");
    headerBytes.push(key.charCodeAt(0));
    pushU16BE(headerBytes, encoded.length);
    for (const b of encoded) headerBytes.push(b);
  };
  pushField("a", options.designName ?? "soc_top;UserID=0XFFFFFFFF");
  pushField("b", options.partName ?? "7a35ticsg324-1L");
  pushField("c", options.buildDate ?? "2026/01/15");
  pushField("d", options.buildTime ?? "12:34:56");
  headerBytes.push(0x65); // 'e'
  pushU32BE(headerBytes, payloadBuf.length);

  return Buffer.concat([
    Buffer.from(headerBytes),
    payloadBuf,
    ...(options.appendAfterBitPayload !== undefined
      ? [Buffer.from(options.appendAfterBitPayload)]
      : []),
  ]);
};

export interface LatticeIce40BitstreamFixtureOptions {
  readonly comments?: readonly string[];
  readonly cramWidth?: number;
  readonly cramHeight?: number;
  readonly cramBank0Pattern?: number;
  readonly freqrange?: "low" | "medium" | "high";
  readonly warmboot?: boolean;
  readonly nosleep?: boolean;
  readonly bramBankWidthBits?: number;
  readonly ebrBlocks?: readonly {
    readonly bank: number;
    readonly slot: number;
    readonly bytes: Uint8Array;
  }[];
  readonly corruptCrc?: boolean;
  readonly includeWakeup?: boolean;
  readonly trailingBytes?: Uint8Array;
}

/** Synthesize a spec-compliant Lattice iCE40 `.bin` bitstream fixture (with valid CRC-16-CCITT). */
export const buildLatticeIce40Bitstream = (
  options: LatticeIce40BitstreamFixtureOptions = {},
): Buffer => {
  const out: number[] = [];

  if (options.comments !== undefined && options.comments.length > 0) {
    out.push(0xff, 0x00);
    for (const line of options.comments) {
      for (const b of Buffer.from(line, "utf8")) out.push(b);
      out.push(0x00);
    }
    out.push(0x00, 0xff);
  }

  let crc = 0;
  const writeByte = (b: number): void => {
    const v = b & 0xff;
    out.push(v);
    crc = updateIce40Crc16(crc, v);
  };

  // Sync preamble 7E AA 99 7E
  writeByte((ICE40_SYNC_WORD >>> 24) & 0xff);
  writeByte((ICE40_SYNC_WORD >>> 16) & 0xff);
  writeByte((ICE40_SYNC_WORD >>> 8) & 0xff);
  writeByte(ICE40_SYNC_WORD & 0xff);

  // Freqrange
  const freq =
    options.freqrange === "high" ? 2 : options.freqrange === "medium" ? 1 : 0;
  writeByte(0x51);
  writeByte(freq);

  // Reset CRC (0x01 0x05 -> crc = 0xFFFF)
  writeByte(0x01);
  writeByte(0x05);
  crc = 0xffff;

  // Warmboot / nosleep
  const wbFlag =
    ((options.warmboot ?? true) ? 0x20 : 0x00) |
    (options.nosleep ? 0x01 : 0x00);
  writeByte(0x92);
  writeByte(0x00);
  writeByte(wbFlag);

  // CRAM banks (default iCE40 1k: 332 x 144 -> 5976 bytes/bank; callers can shrink for fast unit tests).
  const cramWidth = options.cramWidth ?? 332;
  const cramHeight = options.cramHeight ?? 144;
  writeByte(0x62);
  writeByte(((cramWidth - 1) >>> 8) & 0xff);
  writeByte((cramWidth - 1) & 0xff);
  writeByte(0x72);
  writeByte((cramHeight >>> 8) & 0xff);
  writeByte(cramHeight & 0xff);
  writeByte(0x82);
  writeByte(0x00);
  writeByte(0x00);

  const cramBytesPerBank = (cramWidth * cramHeight) / 8;
  for (let bank = 0; bank < 4; bank++) {
    writeByte(0x11);
    writeByte(bank);
    writeByte(0x01);
    writeByte(0x01);
    const fill = bank === 0 ? (options.cramBank0Pattern ?? 0xa5) : 0x00;
    for (let i = 0; i < cramBytesPerBank; i++) writeByte(fill);
    writeByte(0x00);
    writeByte(0x00);
  }

  // BRAM banks (0x03 chunks, 256 rows split into 2 x 128-row chunks just like icepack.cc).
  if (options.ebrBlocks !== undefined && options.ebrBlocks.length > 0) {
    const bramWidthBits = options.bramBankWidthBits ?? 64; // 4 EBR slots x 16 bits
    const bramWidthBytes = bramWidthBits / 8;
    const bankArrays = Array.from(
      { length: 4 },
      () => new Uint8Array(bramWidthBytes * 256),
    );
    for (const block of options.ebrBlocks) {
      packIce40EbrSlot(
        bankArrays[block.bank]!,
        bramWidthBytes,
        block.slot,
        block.bytes,
      );
    }

    writeByte(0x62);
    writeByte(((bramWidthBits - 1) >>> 8) & 0xff);
    writeByte((bramWidthBits - 1) & 0xff);
    writeByte(0x72);
    writeByte(0x00);
    writeByte(128);

    for (let bank = 0; bank < 4; bank++) {
      writeByte(0x11);
      writeByte(bank);
      for (const rowOffset of [0, 128]) {
        writeByte(0x82);
        writeByte((rowOffset >>> 8) & 0xff);
        writeByte(rowOffset & 0xff);
        writeByte(0x01);
        writeByte(0x03);
        const startByte = rowOffset * bramWidthBytes;
        const endByte = (rowOffset + 128) * bramWidthBytes;
        for (let i = startByte; i < endByte; i++) {
          writeByte(bankArrays[bank]![i]!);
        }
        writeByte(0x00);
        writeByte(0x00);
      }
    }
  }

  // CRC check (0x22 + crc_hi + crc_lo)
  writeByte(0x22);
  const crcCheck = options.corruptCrc ? crc ^ 0x00ff : crc;
  writeByte((crcCheck >>> 8) & 0xff);
  writeByte(crcCheck & 0xff);

  if (options.includeWakeup !== false) {
    writeByte(0x01);
    writeByte(0x06);
    out.push(0x00);
  }
  if (options.trailingBytes !== undefined) {
    for (const b of options.trailingBytes) out.push(b);
  }
  return Buffer.from(out);
};

/** Wrap one or more Lattice iCE40 images inside an IceStorm `icemulti` 5x32-byte MultiBoot container. */
export const buildLatticeIce40MultibootBitstream = (
  images: readonly Buffer[],
  options?: {
    readonly coldboot?: boolean;
    readonly externalSlotAddress?: number;
  },
): Buffer => {
  const headerBytes = 5 * 32;
  const offsets: number[] = [];
  let cursor = headerBytes;
  for (const img of images) {
    offsets.push(cursor);
    cursor += img.length;
  }
  const slotAddrs = [
    options?.externalSlotAddress ?? offsets[0] ?? headerBytes,
    offsets[0] ?? headerBytes,
    offsets[1] ?? offsets[0] ?? headerBytes,
    offsets[0] ?? headerBytes,
    offsets[0] ?? headerBytes,
  ];
  const header = Buffer.alloc(headerBytes);
  for (let slot = 0; slot < 5; slot++) {
    const base = slot * 32;
    const addr = slotAddrs[slot]!;
    header.set(
      [
        0x7e,
        0xaa,
        0x99,
        0x7e,
        0x92,
        0x00,
        slot === 0 && options?.coldboot ? 0x10 : 0x00,
        0x44,
        0x03,
        (addr >>> 16) & 0xff,
        (addr >>> 8) & 0xff,
        addr & 0xff,
        0x82,
        0x00,
        0x00,
        0x01,
        0x08,
      ],
      base,
    );
  }
  return Buffer.concat([header, ...images]);
};
