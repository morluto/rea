import { byteToHex } from "../../kernel/byteToHex.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { readUint16At, readUint32At } from "../binaryContainer.js";
import { boundedList } from "../boundedList.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import {
  FPGA_INLINE_MULTIBOOT_TARGETS_LIMIT,
  FPGA_INLINE_OVERWRITTEN_FARS_LIMIT,
  FPGA_INLINE_REGISTER_WRITES_LIMIT,
  type FpgaBitstreamEntryMetadata,
  type FpgaBitstreamMetadata,
} from "../formatMetadata/fpgaBitstreamMetadata.js";
import {
  XILINX_BIT_HEADER_MAGIC,
  XILINX_SYNC_WORD,
  XILINX_SYNC_WORD_SWAPPED,
  readXilinxWordAt,
} from "./fpgaBitstreamRecognition.js";
import type { RegionDecodeFailure } from "./regionDecoder.js";

/** Every Xilinx 7-Series configuration frame is 101 32-bit words (404 bytes). */
export const XILINX7_FRAME_WORDS = 101;
export const XILINX7_FRAME_BYTES = XILINX7_FRAME_WORDS * 4;
/** Bit 31 set on a tagged frame header word means the exact hardware FAR is unknown (low 26 bits hold the last anchor FAR). */
export const XILINX7_UNKNOWN_FAR_FLAG = 0x8000_0000;
/** Header bytes per serialized Xilinx frame record: uint32be far_or_anchor_tag + uint32be seq_index. */
export const XILINX7_TAGGED_FRAME_HEADER_BYTES = 8;
/** Canonical tagged frame record: 8-byte header + 404-byte frame payload. */
export const XILINX7_TAGGED_FRAME_BYTES =
  XILINX7_TAGGED_FRAME_HEADER_BYTES + XILINX7_FRAME_BYTES;
/** Every Xilinx 7-Series Block Type 1 BRAM column spans 128 minor frames. */
export const XILINX7_BRAM_MINOR_FRAMES = 128;
/** Ten RAMB36 tiles per clock-region column (5 below HCLK word 50, 5 above). */
export const XILINX7_BRAM_TILES_PER_FRAME = 10;
/** One RAMB18 half holds 2048 data bytes (INIT_00..3F) and 256 parity bytes (INITP_00..07). */
export const XILINX7_RAMB18_DATA_BYTES = 2048;
export const XILINX7_RAMB18_PARITY_BYTES = 256;

const XILINX_HCLK_WORD_INDEX = 50;
const XILINX_WORDS_PER_BRAM_TILE = 10;
const XILINX_BUS_WIDTH_SYNC = 0x0000_00bb;
const XILINX_BUS_WIDTH_DETECT = 0x1122_0044;
const XILINX_BUS_WIDTH_SYNC_SWAPPED = 0x0000_00dd;
const XILINX_BUS_WIDTH_DETECT_SWAPPED = 0x8844_0022;
const XILINX_NOP_WORD = 0x2000_0000;
const XILINX7_CRC32C_POLY_REFLECTED = 0x82f6_3b78;

/**
 * UG470 37-bit Castagnoli CRC-32C update over one configuration write:
 * 32 data bits (LSB-first) followed by 5 register-address bits (LSB-first).
 */
export const updateXilinx7Crc32c = (
  crc: number,
  regAddr: number,
  word: number,
): number => {
  let c = crc >>> 0;
  for (let i = 0; i < 32; i++) {
    const bit = ((word >>> i) ^ c) & 1;
    c = (c >>> 1) ^ (bit !== 0 ? XILINX7_CRC32C_POLY_REFLECTED : 0);
  }
  const reg5 = regAddr & 0x1f;
  for (let i = 0; i < 5; i++) {
    const bit = ((reg5 >>> i) ^ c) & 1;
    c = (c >>> 1) ^ (bit !== 0 ? XILINX7_CRC32C_POLY_REFLECTED : 0);
  }
  return c >>> 0;
};

/** UG470 Table 5-20: 7-Series configuration register addresses. */
export const XILINX7_REGISTERS: Readonly<Record<number, string>> = {
  0x00: "CRC",
  0x01: "FAR",
  0x02: "FDRI",
  0x03: "FDRO",
  0x04: "CMD",
  0x05: "CTL0",
  0x06: "MASK",
  0x07: "STAT",
  0x08: "LOUT",
  0x09: "COR0",
  0x0a: "MFWR",
  0x0b: "CBC",
  0x0c: "IDCODE",
  0x0d: "AXSS",
  0x0e: "COR1",
  0x10: "WBSTAR",
  0x11: "TIMER",
  0x14: "RBCRC_SW",
  0x16: "BOOTSTS",
  0x18: "CTL1",
  0x1f: "BSPI",
};

const REG_CRC = 0x00;
const REG_FAR = 0x01;
const REG_FDRI = 0x02;
const REG_CMD = 0x04;
const REG_CTL0 = 0x05;
const REG_MASK = 0x06;
const REG_LOUT = 0x08;
const REG_COR0 = 0x09;
const REG_MFWR = 0x0a;
const REG_CBC = 0x0b;
const REG_IDCODE = 0x0c;
const REG_COR1 = 0x0e;
const REG_WBSTAR = 0x10;
const REG_CTL1 = 0x18;

/** UG470 Table 5-22: 7-Series Command Register (CMD) codes. */
export const XILINX7_COMMANDS: Readonly<Record<number, string>> = {
  0x00: "NULL",
  0x01: "WCFG",
  0x02: "MFW",
  0x03: "LFRM",
  0x04: "RCFG",
  0x05: "START",
  0x06: "RCAP",
  0x07: "RCRC",
  0x08: "AGHIGH",
  0x09: "SWITCH",
  0x0a: "GRESTORE",
  0x0b: "SHUTDOWN",
  0x0c: "GCAPTURE",
  0x0d: "DESYNC",
  0x0f: "IPROG",
  0x10: "CRCC",
  0x11: "LTIMER",
  0x12: "BSPI_READ",
  0x13: "FALL_EDGE",
};

const CMD_WCFG = 0x01;
const CMD_MFW = 0x02;
const CMD_RCRC = 0x07;
const CMD_DESYNC = 0x0d;
const CMD_IPROG = 0x0f;

type Xilinx7Family =
  | "artix-7"
  | "kintex-7"
  | "virtex-7"
  | "spartan-7"
  | "zynq-7000"
  | "7-series"
  | "unknown";

interface Xilinx7DeviceEntry {
  readonly name: string;
  readonly family: Xilinx7Family;
}

/**
 * UG470 Table 1-1 / BSDL 7-Series IDCODE table keyed by bits [27:0]
 * (masking die revision bits [31:28]).
 */
const XILINX7_IDCODES: Readonly<Record<number, Xilinx7DeviceEntry>> = {
  // Spartan-7
  0x0362_2093: { name: "XC7S6", family: "spartan-7" },
  0x0362_0093: { name: "XC7S15", family: "spartan-7" },
  0x037c_4093: { name: "XC7S25", family: "spartan-7" },
  0x0362_f093: { name: "XC7S50", family: "spartan-7" },
  0x037c_8093: { name: "XC7S75", family: "spartan-7" },
  0x037c_7093: { name: "XC7S100", family: "spartan-7" },
  // Artix-7
  0x037c_3093: { name: "XC7A12T", family: "artix-7" },
  0x0362_e093: { name: "XC7A15T", family: "artix-7" },
  0x037c_2093: { name: "XC7A25T", family: "artix-7" },
  0x0362_d093: { name: "XC7A35T", family: "artix-7" },
  0x0362_c093: { name: "XC7A50T", family: "artix-7" },
  0x0363_2093: { name: "XC7A75T", family: "artix-7" },
  0x0363_1093: { name: "XC7A100T", family: "artix-7" },
  0x0363_6093: { name: "XC7A200T", family: "artix-7" },
  // Kintex-7
  0x0364_7093: { name: "XC7K70T", family: "kintex-7" },
  0x0364_c093: { name: "XC7K160T", family: "kintex-7" },
  0x0365_1093: { name: "XC7K325T", family: "kintex-7" },
  0x0374_7093: { name: "XC7K355T", family: "kintex-7" },
  0x0365_6093: { name: "XC7K410T", family: "kintex-7" },
  0x0375_2093: { name: "XC7K420T", family: "kintex-7" },
  0x0375_1093: { name: "XC7K480T", family: "kintex-7" },
  // Virtex-7
  0x0367_1093: { name: "XC7V585T", family: "virtex-7" },
  0x036b_3093: { name: "XC7V2000T", family: "virtex-7" },
  0x0366_7093: { name: "XC7VX330T", family: "virtex-7" },
  0x0368_2093: { name: "XC7VX415T", family: "virtex-7" },
  0x0368_7093: { name: "XC7VX485T", family: "virtex-7" },
  0x0369_2093: { name: "XC7VX550T", family: "virtex-7" },
  0x0369_1093: { name: "XC7VX690T", family: "virtex-7" },
  0x0369_6093: { name: "XC7VX980T", family: "virtex-7" },
  0x036d_5093: { name: "XC7VX1140T", family: "virtex-7" },
  // Zynq-7000
  0x0372_3093: { name: "XC7Z007S", family: "zynq-7000" },
  0x0372_2093: { name: "XC7Z010", family: "zynq-7000" },
  0x0373_c093: { name: "XC7Z012S", family: "zynq-7000" },
  0x0372_8093: { name: "XC7Z014S", family: "zynq-7000" },
  0x0373_b093: { name: "XC7Z015", family: "zynq-7000" },
  0x0372_7093: { name: "XC7Z020", family: "zynq-7000" },
  0x0372_c093: { name: "XC7Z030", family: "zynq-7000" },
  0x0373_2093: { name: "XC7Z035", family: "zynq-7000" },
  0x0373_1093: { name: "XC7Z045", family: "zynq-7000" },
  0x0373_6093: { name: "XC7Z100", family: "zynq-7000" },
};

/** Resolve a 32-bit Xilinx JTAG IDCODE to its 7-Series device and family (masking revision bits [31:28]). */
export const lookupXilinx7Device = (
  idcode: number,
): { readonly name: string | null; readonly family: Xilinx7Family } => {
  const masked = idcode & 0x0fff_ffff;
  const known = XILINX7_IDCODES[masked];
  if (known !== undefined) return known;
  return { name: null, family: "unknown" };
};

/** Parsed UG470 Frame Address Register (FAR) components. */
export interface Xilinx7FarAddress {
  readonly raw: number;
  readonly blockType: number;
  readonly half: 0 | 1;
  readonly row: number;
  readonly column: number;
  readonly minor: number;
}

/** Decode a 32-bit Xilinx 7-Series Frame Address Register (UG470 Table 5-21). */
export const decodeXilinx7Far = (far: number): Xilinx7FarAddress => ({
  raw: far >>> 0,
  blockType: (far >>> 23) & 0x7,
  half: ((far >>> 22) & 0x1) as 0 | 1,
  row: (far >>> 17) & 0x1f,
  column: (far >>> 7) & 0x3ff,
  minor: far & 0x7f,
});

/** Encode Xilinx 7-Series FAR bit fields back into a 32-bit word. */
export const encodeXilinx7Far = (fields: {
  readonly blockType: number;
  readonly half: 0 | 1;
  readonly row: number;
  readonly column: number;
  readonly minor: number;
}): number =>
  (((fields.blockType & 0x7) << 23) |
    ((fields.half & 0x1) << 22) |
    ((fields.row & 0x1f) << 17) |
    ((fields.column & 0x3ff) << 7) |
    (fields.minor & 0x7f)) >>>
  0;

const tileWordBaseInFrame = (tileIndex: number): number =>
  tileIndex < 5
    ? tileIndex * XILINX_WORDS_PER_BRAM_TILE
    : XILINX_HCLK_WORD_INDEX + 1 + (tileIndex - 5) * XILINX_WORDS_PER_BRAM_TILE;

/**
 * Closed-form chip-independent Xilinx 7-Series Block Type 1 RAMB18 bit mapping
 * (verified 36,864/36,864 against Project X-Ray Artix-7/Kintex-7/Zynq-7000
 * `segbits_bram_{l,r}.block_ram.db`).
 */
const ramb18DataBitLocation = (
  yIndex: 0 | 1,
  row: number,
  bit: number,
): { readonly frame: number; readonly tileBit: number } => {
  const baseBit = yIndex === 0 ? 0 : 176;
  const frame = (row << 1) | (bit >>> 7);
  const b = bit & 0x7f;
  const sub = b & 0x7;
  const groupOffset = sub < 4 ? sub << 4 : (sub + 1) << 4;
  const tileBit =
    baseBit +
    groupOffset +
    (((b >>> 3) & 1) << 3) +
    (((b >>> 4) & 1) << 2) +
    ((b >>> 5) & 1) +
    (((b >>> 6) & 1) << 1);
  return { frame, tileBit };
};

const ramb18ParityBitLocation = (
  yIndex: 0 | 1,
  row: number,
  bit: number,
): { readonly frame: number; readonly tileBit: number } => {
  const baseBit = yIndex === 0 ? 0 : 176;
  const frame = (row << 4) | (bit >>> 4);
  const p = bit & 0xf;
  const tileBit =
    baseBit +
    64 +
    ((p & 1) << 3) +
    (((p >>> 1) & 1) << 2) +
    ((p >>> 2) & 1) +
    (((p >>> 3) & 1) << 1);
  return { frame, tileBit };
};

/** Decoded RAMB18 half-tile contents (INIT_00..3F data + INITP_00..07 parity). */
export interface DecodedXilinx7Ramb18 {
  readonly data: Uint8Array;
  readonly parity: Uint8Array;
  readonly dataNonZeroBytes: number;
  readonly parityNonZeroBytes: number;
}

/** Zero-allocation check for whether a RAMB18 half contains any non-zero data or parity bit. */
const hasNonZeroXilinx7Ramb18 = (
  columnFrames: ReadonlyMap<number, Uint8Array>,
  tileIndex: number,
  yIndex: 0 | 1,
): boolean => {
  const wordBase = tileWordBaseInFrame(tileIndex);
  for (let row = 0; row < 64; row++) {
    for (let bit = 0; bit < 256; bit++) {
      const { frame, tileBit } = ramb18DataBitLocation(yIndex, row, bit);
      const frameBytes = columnFrames.get(frame);
      if (frameBytes === undefined) continue;
      const wordOffset = (wordBase + (tileBit >>> 5)) * 4;
      const word = readUint32At(frameBytes, wordOffset, false);
      if (((word >>> (tileBit & 31)) & 1) !== 0) return true;
    }
  }
  for (let row = 0; row < 8; row++) {
    for (let bit = 0; bit < 256; bit++) {
      const { frame, tileBit } = ramb18ParityBitLocation(yIndex, row, bit);
      const frameBytes = columnFrames.get(frame);
      if (frameBytes === undefined) continue;
      const wordOffset = (wordBase + (tileBit >>> 5)) * 4;
      const word = readUint32At(frameBytes, wordOffset, false);
      if (((word >>> (tileBit & 31)) & 1) !== 0) return true;
    }
  }
  return false;
};

/**
 * De-swizzle one RAMB18 half (`yIndex` 0 or 1) at `tileIndex` (0..9) from up to
 * 128 Block Type 1 minor frames (each 101 big-endian 32-bit words).
 */
export const decodeXilinx7Ramb18 = (
  columnFrames: ReadonlyMap<number, Uint8Array>,
  tileIndex: number,
  yIndex: 0 | 1,
): DecodedXilinx7Ramb18 => {
  const data = new Uint8Array(XILINX7_RAMB18_DATA_BYTES);
  const parity = new Uint8Array(XILINX7_RAMB18_PARITY_BYTES);
  const wordBase = tileWordBaseInFrame(tileIndex);

  for (let row = 0; row < 64; row++) {
    for (let bit = 0; bit < 256; bit++) {
      const { frame, tileBit } = ramb18DataBitLocation(yIndex, row, bit);
      const frameBytes = columnFrames.get(frame);
      if (frameBytes === undefined) continue;
      const wordOffset = (wordBase + (tileBit >>> 5)) * 4;
      const word = readUint32At(frameBytes, wordOffset, false);
      if (((word >>> (tileBit & 31)) & 1) !== 0) {
        const linearBit = (row << 8) | bit;
        data[linearBit >>> 3]! |= 1 << (linearBit & 7);
      }
    }
  }

  for (let row = 0; row < 8; row++) {
    for (let bit = 0; bit < 256; bit++) {
      const { frame, tileBit } = ramb18ParityBitLocation(yIndex, row, bit);
      const frameBytes = columnFrames.get(frame);
      if (frameBytes === undefined) continue;
      const wordOffset = (wordBase + (tileBit >>> 5)) * 4;
      const word = readUint32At(frameBytes, wordOffset, false);
      if (((word >>> (tileBit & 31)) & 1) !== 0) {
        const linearBit = (row << 8) | bit;
        parity[linearBit >>> 3]! |= 1 << (linearBit & 7);
      }
    }
  }

  let dataNonZeroBytes = 0;
  for (let i = 0; i < data.length; i++)
    if (data[i] !== 0) dataNonZeroBytes += 1;
  let parityNonZeroBytes = 0;
  for (let i = 0; i < parity.length; i++)
    if (parity[i] !== 0) parityNonZeroBytes += 1;

  return { data, parity, dataNonZeroBytes, parityNonZeroBytes };
};

/**
 * Exact inverse of `decodeXilinx7Ramb18`: pack a 2048-byte RAMB18 data image
 * (and optional 256-byte parity image) into 128 404-byte Block Type 1 frames.
 */
export const encodeXilinx7Ramb18IntoFrames = (
  columnFrames: readonly Uint8Array[],
  tileIndex: number,
  yIndex: 0 | 1,
  data: Uint8Array,
  parity?: Uint8Array,
): void => {
  const wordBase = tileWordBaseInFrame(tileIndex);
  const setBit = (frame: number, tileBit: number): void => {
    const frameBytes = columnFrames[frame];
    if (frameBytes === undefined) return;
    const wordOffset = (wordBase + (tileBit >>> 5)) * 4;
    const bitInWord = tileBit & 31;
    // Big-endian 32-bit word: bit 0 is LSB of byte +3, bit 31 is MSB of byte +0.
    const byteInWord = 3 - (bitInWord >>> 3);
    frameBytes[wordOffset + byteInWord]! |= 1 << (bitInWord & 7);
  };

  for (let row = 0; row < 64; row++) {
    for (let bit = 0; bit < 256; bit++) {
      const linearBit = (row << 8) | bit;
      const byteVal = data[linearBit >>> 3] ?? 0;
      if (((byteVal >>> (linearBit & 7)) & 1) !== 0) {
        const { frame, tileBit } = ramb18DataBitLocation(yIndex, row, bit);
        setBit(frame, tileBit);
      }
    }
  }

  if (parity !== undefined) {
    for (let row = 0; row < 8; row++) {
      for (let bit = 0; bit < 256; bit++) {
        const linearBit = (row << 8) | bit;
        const byteVal = parity[linearBit >>> 3] ?? 0;
        if (((byteVal >>> (linearBit & 7)) & 1) !== 0) {
          const { frame, tileBit } = ramb18ParityBitLocation(yIndex, row, bit);
          setBit(frame, tileBit);
        }
      }
    }
  }
};

/**
 * Interleave two 2 KiB RAMB18 halves (`y0` = even bits, `y1` = odd bits) into
 * one 4 KiB RAMB36 linear memory image. Offered as an explicit derivation helper
 * because `RAMB36_IN_USE` lives in device-specific Block Type 0 control frames.
 */
export const interleaveXilinx7Ramb36Data = (
  y0: Uint8Array,
  y1: Uint8Array,
): Uint8Array => {
  const out = new Uint8Array(XILINX7_RAMB18_DATA_BYTES * 2);
  const totalBits = XILINX7_RAMB18_DATA_BYTES * 8;
  for (let i = 0; i < totalBits; i++) {
    const bit0 = ((y0[i >>> 3] ?? 0) >>> (i & 7)) & 1;
    const bit1 = ((y1[i >>> 3] ?? 0) >>> (i & 7)) & 1;
    const outEven = i * 2;
    const outOdd = outEven + 1;
    if (bit0 !== 0) out[outEven >>> 3]! |= 1 << (outEven & 7);
    if (bit1 !== 0) out[outOdd >>> 3]! |= 1 << (outOdd & 7);
  }
  return out;
};

/**
 * Single shared expansion budget enforced before allocation across vendor
 * parsing (comments, register histories, frames, BRAMs, trailing payloads)
 * and canonical `config/registers.json` serialization.
 */
export interface FpgaExpansionBudget {
  readonly limit: number;
  readonly used: number;
  readonly reservedConfigBytes: number;
  readonly charge: (delta: number) => Result<void, RegionDecodeFailure>;
  readonly chargeConfig: (delta: number) => Result<void, RegionDecodeFailure>;
}

/** One decoded region emitted by a vendor FPGA bitstream parser. */
export interface FpgaDecodedRegion {
  readonly path: string;
  readonly byteOffset: number | null;
  readonly declaredSize: number;
  readonly encrypted: boolean;
  readonly limitations: readonly string[];
  readonly formatMetadata: FpgaBitstreamEntryMetadata;
  readonly bytes: Uint8Array;
}

/** Normalized config snapshot serialized into `config/registers.json` for semantic diffing (excludes container variant). */
export interface FpgaNormalizedConfig {
  readonly vendor: "xilinx" | "lattice";
  readonly family: FpgaBitstreamMetadata["family"];
  readonly device_name: string | null;
  readonly idcode: number | null;
  readonly security: FpgaBitstreamMetadata["security"];
  readonly boot: FpgaBitstreamMetadata["boot"];
  readonly registers: readonly {
    readonly register: string;
    readonly value: number;
    readonly decoded: string | null;
  }[];
  readonly cram_geometry: {
    readonly width: number;
    readonly height: number;
  } | null;
  readonly bram_geometry: {
    readonly width: number;
    readonly height: number;
  } | null;
}

/** Result returned by a vendor-specific parser before canonical `config/registers.json` assembly. */
export interface VendorParsedFpgaBitstream {
  readonly metadata: FpgaBitstreamMetadata;
  readonly normalizedConfig: FpgaNormalizedConfig;
  readonly regions: readonly FpgaDecodedRegion[];
  readonly limitations: readonly string[];
  readonly complete: boolean;
}

const decodeBitHeaderString = (
  bytes: Uint8Array,
  start: number,
  length: number,
  field: string,
): Result<string, RegionDecodeFailure> => {
  const slice = bytes.subarray(start, start + length);
  const trimmed =
    slice.length > 0 && slice[slice.length - 1] === 0
      ? slice.subarray(0, slice.length - 1)
      : slice;
  const decoded = decodeUtf8PreservingBomOrNull(trimmed);
  if (decoded === null) {
    return err({
      kind: "malformed",
      message: `byte offset ${String(start)}: Xilinx .bit header field '${field}' is not valid UTF-8`,
    });
  }
  return ok(decoded);
};

interface ParsedXilinxBitHeader {
  readonly design_name: string;
  readonly part_name: string;
  readonly build_date: string;
  readonly build_time: string;
  readonly payload_offset: number;
  readonly payload_length: number;
}

const parseXilinxBitHeader = (
  bytes: Uint8Array,
): Result<ParsedXilinxBitHeader, RegionDecodeFailure> => {
  if (bytes.length < XILINX_BIT_HEADER_MAGIC.length + 1) {
    return err({
      kind: "truncated",
      message: `Xilinx .bit header requires at least ${String(XILINX_BIT_HEADER_MAGIC.length + 1)} bytes, found ${String(bytes.length)}`,
      extent: {
        availableBytes: bytes.length,
        requiredBytes: XILINX_BIT_HEADER_MAGIC.length + 1,
      },
    });
  }
  for (let i = 0; i < XILINX_BIT_HEADER_MAGIC.length; i++) {
    if (bytes[i] !== XILINX_BIT_HEADER_MAGIC[i]) {
      return err({
        kind: "malformed",
        message: `byte offset ${String(i)}: invalid Xilinx .bit header preamble`,
      });
    }
  }
  let pos = XILINX_BIT_HEADER_MAGIC.length;
  const fields: Record<string, string> = {};
  for (const expectedKey of ["a", "b", "c", "d"] as const) {
    if (pos + 3 > bytes.length) {
      return err({
        kind: "truncated",
        message: `Xilinx .bit header field '${expectedKey}' at offset ${String(pos)} is truncated`,
        extent: { availableBytes: bytes.length, requiredBytes: pos + 3 },
      });
    }
    const key = String.fromCharCode(bytes[pos]!);
    if (key !== expectedKey) {
      return err({
        kind: "malformed",
        message: `byte offset ${String(pos)}: expected Xilinx .bit header key '${expectedKey}', got 0x${bytes[pos]!.toString(16)}`,
      });
    }
    const len = readUint16At(bytes, pos + 1, false);
    pos += 3;
    if (pos + len > bytes.length) {
      return err({
        kind: "truncated",
        message: `Xilinx .bit header field '${expectedKey}' declares ${String(len)} bytes at offset ${String(pos)}, exceeding file length ${String(bytes.length)}`,
        extent: { availableBytes: bytes.length, requiredBytes: pos + len },
      });
    }
    const decoded = decodeBitHeaderString(bytes, pos, len, expectedKey);
    if (!decoded.ok) return decoded;
    fields[expectedKey] = decoded.value;
    pos += len;
  }
  if (pos + 5 > bytes.length) {
    return err({
      kind: "truncated",
      message: `Xilinx .bit bitstream length field 'e' at offset ${String(pos)} is truncated`,
      extent: { availableBytes: bytes.length, requiredBytes: pos + 5 },
    });
  }
  if (bytes[pos] !== 0x65) {
    return err({
      kind: "malformed",
      message: `byte offset ${String(pos)}: expected Xilinx .bit payload key 'e', got 0x${bytes[pos]!.toString(16)}`,
    });
  }
  const payloadLength = readUint32At(bytes, pos + 1, false);
  const payloadOffset = pos + 5;
  if (payloadOffset + payloadLength > bytes.length) {
    return err({
      kind: "truncated",
      message: `Xilinx .bit payload declares ${String(payloadLength)} bytes at offset ${String(payloadOffset)}, exceeding file length ${String(bytes.length)}`,
      extent: {
        availableBytes: bytes.length,
        requiredBytes: payloadOffset + payloadLength,
      },
    });
  }
  return ok({
    design_name: fields["a"]!,
    part_name: fields["b"]!,
    build_date: fields["c"]!,
    build_time: fields["d"]!,
    payload_offset: payloadOffset,
    payload_length: payloadLength,
  });
};

const isAllZero = (bytes: Uint8Array): boolean => {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) return false;
  return true;
};

/** Zero-allocation check over a byte slice (bit-reversal of 0x00 is still 0x00). */
const isSliceAllZero = (
  bytes: Uint8Array,
  start: number,
  length: number,
): boolean => {
  const end = start + length;
  for (let i = start; i < end; i++) if (bytes[i] !== 0) return false;
  return true;
};

const registerWriteBudgetBytes = (
  register: string,
  decoded: string | null,
): number => 64 + register.length * 2 + (decoded?.length ?? 4) * 2;

interface TaggedFrameRecord {
  /** Exact 26-bit hardware FAR when established, or null when only anchor+sequence order is known. */
  readonly exactFar: number | null;
  readonly sortFar: number;
  readonly sortSeq: number;
  readonly bytes: Uint8Array;
}

/**
 * Serialize sorted address-tagged frames (`[uint32be farTag, uint32be seqTag, frame[404]]`),
 * setting bit 31 (`0x80000000`) on `farTag` and preserving the 1-based `seqTag` whenever
 * the exact hardware FAR is unknown, charging the shared expansion budget before allocation.
 */
const serializeTaggedFrames = (
  entries: Iterable<TaggedFrameRecord>,
  budget: FpgaExpansionBudget,
): Result<
  { readonly bytes: Uint8Array; readonly unknownAddressCount: number },
  RegionDecodeFailure
> => {
  const sorted = [...entries].sort((a, b) =>
    a.sortFar !== b.sortFar ? a.sortFar - b.sortFar : a.sortSeq - b.sortSeq,
  );
  const totalBytes = sorted.length * XILINX7_TAGGED_FRAME_BYTES;
  const charged = budget.charge(totalBytes);
  if (!charged.ok) return charged;
  const out = new Uint8Array(totalBytes);
  let unknownAddressCount = 0;
  for (let i = 0; i < sorted.length; i++) {
    const rec = sorted[i]!;
    const base = i * XILINX7_TAGGED_FRAME_BYTES;
    let farTag: number;
    let seqTag: number;
    if (rec.exactFar !== null) {
      farTag = rec.exactFar >>> 0;
      seqTag = 0;
    } else {
      unknownAddressCount += 1;
      farTag = (XILINX7_UNKNOWN_FAR_FLAG | (rec.sortFar & 0x03ff_ffff)) >>> 0;
      seqTag = rec.sortSeq >>> 0;
    }
    out[base] = (farTag >>> 24) & 0xff;
    out[base + 1] = (farTag >>> 16) & 0xff;
    out[base + 2] = (farTag >>> 8) & 0xff;
    out[base + 3] = farTag & 0xff;
    out[base + 4] = (seqTag >>> 24) & 0xff;
    out[base + 5] = (seqTag >>> 16) & 0xff;
    out[base + 6] = (seqTag >>> 8) & 0xff;
    out[base + 7] = seqTag & 0xff;
    out.set(rec.bytes, base + XILINX7_TAGGED_FRAME_HEADER_BYTES);
  }
  return ok({ bytes: out, unknownAddressCount });
};

const decodeSbits = (
  sbits: number,
): FpgaBitstreamMetadata["security"]["readback_security"] => {
  if (sbits === 0) return "none";
  if (sbits === 1) return "readback-disabled";
  return "readback-and-reconfig-disabled";
};

const hex32 = (value: number): string =>
  `0x${(value >>> 0).toString(16).padStart(8, "0")}`;

/** Parse a Xilinx 7-Series `.bit` or `.bin` (normal or bit-swapped) bitstream. */
export const parseXilinx7Bitstream = (
  bytes: Uint8Array,
  variant: "xilinx-7series-bit" | "xilinx-7series-bin",
  budget: FpgaExpansionBudget,
): Result<VendorParsedFpgaBitstream, RegionDecodeFailure> => {
  let header: ParsedXilinxBitHeader | null = null;
  let streamStart = 0;
  let streamEnd = bytes.length;

  if (variant === "xilinx-7series-bit") {
    const parsedHeader = parseXilinxBitHeader(bytes);
    if (!parsedHeader.ok) return parsedHeader;
    header = parsedHeader.value;
    streamStart = header.payload_offset;
    streamEnd = header.payload_offset + header.payload_length;
  }

  // Locate sync word (`0xAA995566` or bit-reversed `0x5599AA66`).
  let syncOffset = -1;
  let bitSwapped = false;
  for (let pos = streamStart; pos + 4 <= streamEnd; pos += 4) {
    const raw = readUint32At(bytes, pos, false);
    if (raw === XILINX_SYNC_WORD) {
      syncOffset = pos;
      bitSwapped = false;
      break;
    }
    if (raw === XILINX_SYNC_WORD_SWAPPED) {
      syncOffset = pos;
      bitSwapped = true;
      break;
    }
    const allowedNormal =
      raw === 0xffff_ffff ||
      raw === 0x0000_0000 ||
      raw === XILINX_BUS_WIDTH_SYNC ||
      raw === XILINX_BUS_WIDTH_DETECT;
    const allowedSwapped =
      raw === XILINX_BUS_WIDTH_SYNC_SWAPPED ||
      raw === XILINX_BUS_WIDTH_DETECT_SWAPPED;
    if (!allowedNormal && !allowedSwapped) {
      return err({
        kind: "malformed",
        message: `byte offset ${String(pos)}: unexpected pre-sync word ${hex32(raw)} before Xilinx 7-Series sync word`,
      });
    }
  }
  if (syncOffset < 0) {
    return err({
      kind: "malformed",
      message:
        "Xilinx 7-Series sync word (0xAA995566) not found in bitstream payload",
    });
  }

  // State tracked across configuration packet stream.
  let pos = syncOffset + 4;
  let totalPackets = 0;
  let type1Packets = 0;
  let type2Packets = 0;
  let nopPackets = 0;
  let lastType1Reg: number | null = null;
  let currentFar = 0;
  let farExplicitlySetSinceLastFrame = false;
  let autoIncrementSeq = 0;
  let activeCmd = 0;
  let idcode: number | null = null;
  let established7Series = false;
  let unestablishedFamilySkippedFrames = false;
  let maskRaw: number | null = null;
  let ctl0Raw: number | null = null;
  let ctl0Effective: number | null = null;
  let ctl1Raw: number | null = null;
  let cor0Raw: number | null = null;
  let cor1Raw: number | null = null;
  let cbcIvHex: string | null = null;
  let runningCrc = 0;
  let crcPacketsSeen = 0;
  let crcValidCount = 0;
  let crcInvalidCount = 0;
  let iprogTriggered = false;
  let terminated = false;
  let encrypted = false;
  let encryptedPayloadBytes = 0;
  let encryptedPayloadFirstOffset: number | null = null;
  let encryptedPayloadContiguous = true;
  let encryptedPayloadExpectedNext = -1;

  let totalFrames = 0;
  let clbFramesCount = 0;
  let bramFramesCount = 0;
  let cfgClbFramesCount = 0;
  let otherFramesCount = 0;
  let duplicateFarOverwrites = 0;
  const overwrittenFarSet = new Set<number>();
  const overwrittenFarList: number[] = [];

  const registerWrites: {
    readonly register: string;
    readonly value: number;
    readonly decoded: string | null;
  }[] = [];
  const multibootTargets: {
    readonly start_address: number;
    readonly rs_bits: number;
    readonly rs_ts_b: boolean;
  }[] = [];
  const limitations: string[] = [];

  // Tracked plaintext frames (Block Types 0, 1, 2, and 3..7):
  const clbFrames = new Map<string, TaggedFrameRecord>();
  let clbOverwriteCount = 0;
  const cfgClbFrames = new Map<string, TaggedFrameRecord>();
  let cfgClbOverwriteCount = 0;
  const otherFrames = new Map<string, TaggedFrameRecord>();
  let otherOverwriteCount = 0;
  const unaddressedBramFrames = new Map<string, TaggedFrameRecord>();
  const bramColumns = new Map<
    string,
    {
      readonly half: 0 | 1;
      readonly row: number;
      readonly column: number;
      readonly frames: Map<number, Uint8Array>;
      overwrites: number;
    }
  >();

  // Last real data frame written via FDRI (replicated by MFWR in COMPRESS=TRUE bitstreams),
  // and last single-frame FDRI buffered until LOUT supplies its exact FAR (or flushed on next non-NOP packet).
  let lastFdriFrame: Uint8Array | null = null;
  let pendingDebugFrame: {
    readonly tentativeFar: number;
    readonly checkOverwrite: boolean;
    readonly seqIndex: number;
    readonly bytes: Uint8Array;
  } | null = null;

  let unalignedFdriLimitationAdded = false;
  let nonSequentialBramLimitationAdded = false;
  let crcMismatchLimitationAdded = false;

  const pushRegisterWrite = (
    register: string,
    value: number,
    decoded: string | null,
  ): Result<void, RegionDecodeFailure> => {
    const charged = budget.chargeConfig(
      registerWriteBudgetBytes(register, decoded),
    );
    if (!charged.ok) return charged;
    registerWrites.push({ register, value, decoded });
    return ok(undefined);
  };

  const extractFrameBytes = (
    frameStartOffset: number,
  ): Result<Uint8Array, RegionDecodeFailure> => {
    const preflight = budget.charge(XILINX7_FRAME_BYTES);
    if (!preflight.ok) return preflight;
    const out = new Uint8Array(XILINX7_FRAME_BYTES);
    if (!bitSwapped) {
      out.set(
        bytes.subarray(
          frameStartOffset,
          frameStartOffset + XILINX7_FRAME_BYTES,
        ),
      );
      return ok(out);
    }
    for (let w = 0; w < XILINX7_FRAME_WORDS; w++) {
      const word = readXilinxWordAt(bytes, frameStartOffset + w * 4, true);
      out[w * 4] = (word >>> 24) & 0xff;
      out[w * 4 + 1] = (word >>> 16) & 0xff;
      out[w * 4 + 2] = (word >>> 8) & 0xff;
      out[w * 4 + 3] = word & 0xff;
    }
    return ok(out);
  };

  const recordOverwrittenFar = (
    farWord: number,
  ): Result<void, RegionDecodeFailure> => {
    if (!overwrittenFarSet.has(farWord)) {
      const charged = budget.charge(16);
      if (!charged.ok) return charged;
      overwrittenFarSet.add(farWord);
      overwrittenFarList.push(farWord);
    }
    return ok(undefined);
  };

  const storeTaggedMapFrame = (
    map: Map<string, TaggedFrameRecord>,
    farWord: number,
    frameBytes: Uint8Array,
    checkOverwrite: boolean,
    seqIndex: number,
    onOverwrite: () => void,
  ): Result<void, RegionDecodeFailure> => {
    const key =
      seqIndex === 0
        ? `far:${String(farWord)}`
        : `bulk:${String(farWord)}:${String(seqIndex)}`;
    const existing = map.get(key);
    if (existing !== undefined) {
      // Ignore duplicate zero pipeline flush frames (e.g. per-frame CRC row boundaries).
      if (
        checkOverwrite &&
        !(isAllZero(existing.bytes) && isAllZero(frameBytes))
      ) {
        duplicateFarOverwrites += 1;
        onOverwrite();
        const ovRes = recordOverwrittenFar(farWord);
        if (!ovRes.ok) return ovRes;
      }
    }
    map.set(key, {
      exactFar: seqIndex === 0 ? farWord : null,
      sortFar: farWord,
      sortSeq: seqIndex,
      bytes: frameBytes,
    });
    return ok(undefined);
  };

  const storeFrameAtFar = (
    farWord: number,
    frameBytes: Uint8Array,
    checkOverwrite: boolean,
    seqIndex: number,
  ): Result<void, RegionDecodeFailure> => {
    const far = decodeXilinx7Far(farWord);
    totalFrames += 1;

    if (far.blockType === 0) {
      clbFramesCount += 1;
      return storeTaggedMapFrame(
        clbFrames,
        farWord,
        frameBytes,
        checkOverwrite,
        seqIndex,
        () => {
          clbOverwriteCount += 1;
        },
      );
    }

    if (far.blockType === 1) {
      bramFramesCount += 1;
      if (seqIndex > 0) {
        return storeTaggedMapFrame(
          unaddressedBramFrames,
          farWord,
          frameBytes,
          false,
          seqIndex,
          () => {
            // Unaddressed BRAM frames carry distinct monotonic seqIndex keys.
          },
        );
      }
      const colKey = `${String(far.half)}:${String(far.row)}:${String(far.column)}`;
      let colEntry = bramColumns.get(colKey);
      if (colEntry === undefined) {
        colEntry = {
          half: far.half,
          row: far.row,
          column: far.column,
          frames: new Map<number, Uint8Array>(),
          overwrites: 0,
        };
        bramColumns.set(colKey, colEntry);
      }
      const existing = colEntry.frames.get(far.minor);
      if (existing !== undefined) {
        if (checkOverwrite && !(isAllZero(existing) && isAllZero(frameBytes))) {
          duplicateFarOverwrites += 1;
          colEntry.overwrites += 1;
          const ovRes = recordOverwrittenFar(farWord);
          if (!ovRes.ok) return ovRes;
        }
      }
      colEntry.frames.set(far.minor, frameBytes);
      return ok(undefined);
    }

    if (far.blockType === 2) {
      cfgClbFramesCount += 1;
      return storeTaggedMapFrame(
        cfgClbFrames,
        farWord,
        frameBytes,
        checkOverwrite,
        seqIndex,
        () => {
          cfgClbOverwriteCount += 1;
        },
      );
    }

    otherFramesCount += 1;
    return storeTaggedMapFrame(
      otherFrames,
      farWord,
      frameBytes,
      checkOverwrite,
      seqIndex,
      () => {
        otherOverwriteCount += 1;
      },
    );
  };

  const flushPendingDebugFrame = (): Result<void, RegionDecodeFailure> => {
    if (pendingDebugFrame === null) return ok(undefined);
    const pending = pendingDebugFrame;
    pendingDebugFrame = null;
    return storeFrameAtFar(
      pending.tentativeFar,
      pending.bytes,
      pending.checkOverwrite,
      pending.seqIndex,
    );
  };

  while (pos + 4 <= streamEnd && !terminated) {
    const headerWord = readXilinxWordAt(bytes, pos, bitSwapped);
    pos += 4;
    const packetType = (headerWord >>> 29) & 0x7;
    const opcode = (headerWord >>> 27) & 0x3;

    if (packetType === 0 && headerWord === 0x0000_0000) {
      // In UG470 DEBUGBITSTREAM mode, Type 0 zero words emitted under WCFG are
      // pipeline-flush pad words that still feed the CRC-32C register as FDRI.
      if (!encrypted && activeCmd === CMD_WCFG) {
        runningCrc = updateXilinx7Crc32c(runningCrc, REG_FDRI, 0);
      }
      continue;
    }
    if (packetType !== 1 && packetType !== 2) {
      return err({
        kind: "malformed",
        message: `byte offset ${String(pos - 4)}: invalid Xilinx 7-Series packet type ${String(packetType)} (${hex32(headerWord)})`,
      });
    }

    totalPackets += 1;
    let regAddr: number;
    let wordCount: number;

    if (packetType === 1) {
      type1Packets += 1;
      if (opcode === 0) {
        nopPackets += 1;
        continue;
      }
      if (opcode === 3) {
        return err({
          kind: "malformed",
          message: `byte offset ${String(pos - 4)}: reserved Type 1 opcode 3 (${hex32(headerWord)})`,
        });
      }
      regAddr = (headerWord >>> 13) & 0x3fff;
      wordCount = headerWord & 0x7ff;
      lastType1Reg = regAddr;
    } else {
      type2Packets += 1;
      if (lastType1Reg === null) {
        return err({
          kind: "malformed",
          message: `byte offset ${String(pos - 4)}: Xilinx Type 2 packet without preceding Type 1 packet`,
        });
      }
      if (opcode === 0) {
        nopPackets += 1;
        continue;
      }
      if (opcode === 3) {
        return err({
          kind: "malformed",
          message: `byte offset ${String(pos - 4)}: reserved Type 2 opcode 3 (${hex32(headerWord)})`,
        });
      }
      regAddr = lastType1Reg;
      wordCount = headerWord & 0x07ff_ffff;
    }

    const dataStart = pos;
    const payloadBytes = wordCount * 4;
    if (dataStart + payloadBytes > streamEnd) {
      return err({
        kind: "truncated",
        message: `Xilinx packet at offset ${String(dataStart - 4)} (${XILINX7_REGISTERS[regAddr] ?? `reg_0x${regAddr.toString(16)}`}) declares ${String(wordCount)} words (${String(payloadBytes)} bytes), exceeding bitstream length`,
        extent: {
          availableBytes: streamEnd - streamStart,
          requiredBytes: dataStart - streamStart + payloadBytes,
        },
      });
    }
    pos += payloadBytes;

    // Only process Write packets (opcode === 2).
    if (opcode !== 2 || wordCount === 0) continue;

    // Feed UG470 37-bit CRC-32C for all plaintext writes except LOUT (0x08) and CRC (0x00).
    if (!encrypted && regAddr !== REG_CRC && regAddr !== REG_LOUT) {
      for (let i = 0; i < wordCount; i++) {
        const dw = readXilinxWordAt(bytes, dataStart + i * 4, bitSwapped);
        runningCrc = updateXilinx7Crc32c(runningCrc, regAddr, dw);
      }
    }

    if (regAddr === REG_CRC) {
      const flushed = flushPendingDebugFrame();
      if (!flushed.ok) return flushed;
      crcPacketsSeen += 1;
      if (!encrypted) {
        const declaredCrc = readXilinxWordAt(bytes, dataStart, bitSwapped);
        if (declaredCrc === runningCrc) {
          crcValidCount += 1;
        } else {
          crcInvalidCount += 1;
          if (!crcMismatchLimitationAdded) {
            crcMismatchLimitationAdded = true;
            limitations.push(
              `Xilinx 7-Series CRC-32C mismatch at offset ${String(dataStart - 4)}: declared ${hex32(declaredCrc)}, computed ${hex32(runningCrc)}.`,
            );
          }
        }
        // Reset running CRC after checking so subsequent CRC blocks verify independently.
        runningCrc = 0;
      }
      continue;
    }

    if (regAddr === REG_LOUT) {
      const loutFar = readXilinxWordAt(bytes, dataStart, bitSwapped);
      // In Vivado DEBUGBITSTREAM mode, LOUT immediately follows each 1-frame FDRI
      // (CLB, BRAM, CFG_CLB, or other block type) with its exact hardware FAR.
      if (!encrypted && established7Series && pendingDebugFrame !== null) {
        const pending = pendingDebugFrame;
        pendingDebugFrame = null;
        const stored = storeFrameAtFar(loutFar, pending.bytes, true, 0);
        if (!stored.ok) return stored;
      }
      continue;
    }

    if (regAddr === REG_MFWR) {
      const flushed = flushPendingDebugFrame();
      if (!flushed.ok) return flushed;
      if (encrypted) {
        encryptedPayloadBytes += payloadBytes;
        continue;
      }
      if (!established7Series) {
        unestablishedFamilySkippedFrames = true;
        continue;
      }
      // UG470 COMPRESS=TRUE: the initial MFWR (wc=8) right after FDRI+CMD=MFW
      // without a new FAR commits the frame already buffered at FDRI's final FAR;
      // subsequent FAR+MFWR (wc=4) pairs replicate lastFdriFrame into currentFar.
      if (lastFdriFrame !== null && farExplicitlySetSinceLastFrame) {
        const copyCharge = budget.charge(XILINX7_FRAME_BYTES);
        if (!copyCharge.ok) return copyCharge;
        const copy = new Uint8Array(lastFdriFrame);
        const stored = storeFrameAtFar(currentFar, copy, true, 0);
        if (!stored.ok) return stored;
        farExplicitlySetSinceLastFrame = false;
      }
      continue;
    }

    if (regAddr === REG_FDRI) {
      const flushed = flushPendingDebugFrame();
      if (!flushed.ok) return flushed;
      if (encrypted) {
        if (encryptedPayloadFirstOffset === null) {
          encryptedPayloadFirstOffset = dataStart;
          encryptedPayloadExpectedNext = dataStart + payloadBytes;
        } else if (dataStart !== encryptedPayloadExpectedNext) {
          encryptedPayloadContiguous = false;
        } else {
          encryptedPayloadExpectedNext = dataStart + payloadBytes;
        }
        encryptedPayloadBytes += payloadBytes;
        continue;
      }
      if (!established7Series) {
        unestablishedFamilySkippedFrames = true;
        lastFdriFrame = null;
        farExplicitlySetSinceLastFrame = false;
        continue;
      }
      if (activeCmd !== CMD_WCFG && activeCmd !== CMD_MFW) {
        limitations.push(
          `FDRI write at offset ${String(dataStart - 4)} occurred without active WCFG/MFW command (active CMD=${XILINX7_COMMANDS[activeCmd] ?? hex32(activeCmd)}).`,
        );
      }
      const frameCount = Math.floor(wordCount / XILINX7_FRAME_WORDS);
      if (
        wordCount % XILINX7_FRAME_WORDS !== 0 &&
        !unalignedFdriLimitationAdded
      ) {
        unalignedFdriLimitationAdded = true;
        limitations.push(
          `FDRI write at offset ${String(dataStart - 4)} has ${String(wordCount)} words (not a multiple of 101-word 7-Series frames); trailing ${String(wordCount % XILINX7_FRAME_WORDS)} word(s) ignored.`,
        );
      }
      const startFar = decodeXilinx7Far(currentFar);
      let activeCol = startFar.column;
      let activeMinor = startFar.minor;

      for (let f = 0; f < frameCount; f++) {
        const frameOffset = dataStart + f * XILINX7_FRAME_BYTES;

        if (startFar.blockType === 0) {
          // UG470 FDRI pipeline: multi-frame WCFG writes end with 1 trailing all-zero
          // flush frame that pushes the preceding frame into SRAM without writing FAR+f.
          if (
            frameCount > 1 &&
            f === frameCount - 1 &&
            isSliceAllZero(bytes, frameOffset, XILINX7_FRAME_BYTES)
          ) {
            continue;
          }
          const extracted = extractFrameBytes(frameOffset);
          if (!extracted.ok) return extracted;
          const frameBytes = extracted.value;
          lastFdriFrame = frameBytes;
          const isExplicitFirst = farExplicitlySetSinceLastFrame && f === 0;
          const withinSingleColumn =
            farExplicitlySetSinceLastFrame && startFar.minor + f < 128;
          const exactFar = withinSingleColumn
            ? encodeXilinx7Far({ ...startFar, minor: startFar.minor + f })
            : currentFar;
          if (frameCount === 1) {
            const seq = withinSingleColumn ? 0 : ++autoIncrementSeq;
            pendingDebugFrame = {
              tentativeFar: exactFar,
              checkOverwrite: isExplicitFirst || withinSingleColumn,
              seqIndex: seq,
              bytes: frameBytes,
            };
          } else {
            const seq = withinSingleColumn ? 0 : ++autoIncrementSeq;
            const stored = storeFrameAtFar(
              exactFar,
              frameBytes,
              isExplicitFirst || withinSingleColumn,
              seq,
            );
            if (!stored.ok) return stored;
          }
        } else if (startFar.blockType === 1) {
          // Trailing 1-2 all-zero hardware pipeline flush frames past minor 127 are normal in 7-Series WCFG.
          if (activeMinor >= XILINX7_BRAM_MINOR_FRAMES) {
            const remainingFrames = frameCount - f;
            if (
              remainingFrames <= 2 &&
              isSliceAllZero(bytes, frameOffset, XILINX7_FRAME_BYTES)
            ) {
              continue;
            }
            if (activeCol + 1 <= 0x3ff) {
              activeCol += 1;
              activeMinor = 0;
            } else {
              if (!nonSequentialBramLimitationAdded) {
                nonSequentialBramLimitationAdded = true;
                limitations.push(
                  "Block Type 1 BRAM FDRI stream exceeded 10-bit FAR column range; overflow frames were skipped.",
                );
              }
              otherFramesCount += 1;
              continue;
            }
          }
          const extracted = extractFrameBytes(frameOffset);
          if (!extracted.ok) return extracted;
          const frameBytes = extracted.value;
          lastFdriFrame = frameBytes;
          const exactFar = encodeXilinx7Far({
            blockType: 1,
            half: startFar.half,
            row: startFar.row,
            column: activeCol,
            minor: activeMinor,
          });
          if (frameCount === 1) {
            const seq = farExplicitlySetSinceLastFrame ? 0 : ++autoIncrementSeq;
            pendingDebugFrame = {
              tentativeFar: farExplicitlySetSinceLastFrame
                ? exactFar
                : currentFar,
              checkOverwrite: farExplicitlySetSinceLastFrame,
              seqIndex: seq,
              bytes: frameBytes,
            };
          } else {
            const seq = farExplicitlySetSinceLastFrame ? 0 : ++autoIncrementSeq;
            const stored = storeFrameAtFar(
              farExplicitlySetSinceLastFrame ? exactFar : currentFar,
              frameBytes,
              farExplicitlySetSinceLastFrame,
              seq,
            );
            if (!stored.ok) return stored;
          }
          activeMinor += 1;
        } else {
          if (
            frameCount > 1 &&
            f === frameCount - 1 &&
            isSliceAllZero(bytes, frameOffset, XILINX7_FRAME_BYTES)
          ) {
            continue;
          }
          const extracted = extractFrameBytes(frameOffset);
          if (!extracted.ok) return extracted;
          const frameBytes = extracted.value;
          lastFdriFrame = frameBytes;
          const withinSingleColumn =
            farExplicitlySetSinceLastFrame && startFar.minor + f < 128;
          const exactFar = withinSingleColumn
            ? encodeXilinx7Far({ ...startFar, minor: startFar.minor + f })
            : currentFar;
          if (frameCount === 1) {
            const seq = withinSingleColumn ? 0 : ++autoIncrementSeq;
            pendingDebugFrame = {
              tentativeFar: exactFar,
              checkOverwrite: farExplicitlySetSinceLastFrame,
              seqIndex: seq,
              bytes: frameBytes,
            };
          } else {
            const seq = withinSingleColumn ? 0 : ++autoIncrementSeq;
            const stored = storeFrameAtFar(
              exactFar,
              frameBytes,
              farExplicitlySetSinceLastFrame && f === 0,
              seq,
            );
            if (!stored.ok) return stored;
          }
        }
      }
      farExplicitlySetSinceLastFrame = false;
      continue;
    }

    const flushedOther = flushPendingDebugFrame();
    if (!flushedOther.ok) return flushedOther;

    if (regAddr === REG_FAR) {
      currentFar = readXilinxWordAt(bytes, dataStart, bitSwapped);
      farExplicitlySetSinceLastFrame = true;
      continue;
    }

    if (regAddr === REG_CBC) {
      const ivByteLen = wordCount * 4;
      const cbcCharge = budget.charge(ivByteLen * 3);
      if (!cbcCharge.ok) return cbcCharge;
      const ivBytes = new Uint8Array(ivByteLen);
      for (let i = 0; i < wordCount; i++) {
        const w = readXilinxWordAt(bytes, dataStart + i * 4, bitSwapped);
        ivBytes[i * 4] = (w >>> 24) & 0xff;
        ivBytes[i * 4 + 1] = (w >>> 16) & 0xff;
        ivBytes[i * 4 + 2] = (w >>> 8) & 0xff;
        ivBytes[i * 4 + 3] = w & 0xff;
      }
      cbcIvHex = Buffer.from(ivBytes).toString("hex");
      const pushed = pushRegisterWrite(
        "CBC",
        readXilinxWordAt(bytes, dataStart, bitSwapped),
        `iv_bytes=${String(ivBytes.length)}`,
      );
      if (!pushed.ok) return pushed;
      continue;
    }

    // Semantic configuration/boot/security register write (excludes per-frame FAR/LOUT/CRC).
    const regName =
      XILINX7_REGISTERS[regAddr] ?? `REG_0x${byteToHex(regAddr & 0xff)}`;
    const word0 = readXilinxWordAt(bytes, dataStart, bitSwapped);
    let decodedNote: string | null = null;

    if (regAddr === REG_CMD) {
      activeCmd = word0 & 0x1f;
      decodedNote = XILINX7_COMMANDS[activeCmd] ?? `CMD_${hex32(word0)}`;
      if (activeCmd === CMD_RCRC) runningCrc = 0;
      if (activeCmd === CMD_IPROG) iprogTriggered = true;
      if (activeCmd === CMD_DESYNC) terminated = true;
    } else if (regAddr === REG_IDCODE) {
      idcode = word0;
      const dev = lookupXilinx7Device(word0);
      established7Series = dev.family !== "unknown";
      decodedNote = dev.name ?? dev.family;
    } else if (regAddr === REG_MASK) {
      maskRaw = word0;
    } else if (regAddr === REG_CTL0) {
      ctl0Raw = word0;
      if (maskRaw !== null) {
        const prev: number = ctl0Effective ?? 0;
        ctl0Effective = ((prev & ~maskRaw) | (word0 & maskRaw)) >>> 0;
      } else {
        ctl0Effective = word0;
      }
      if (((ctl0Effective >>> 6) & 1) === 1) encrypted = true;
      decodedNote = `DEC=${String((ctl0Effective >>> 6) & 1)} EFUSE=${String((ctl0Effective >>> 31) & 1)} SBITS=${String((ctl0Effective >>> 4) & 3)} PERSIST=${String((ctl0Effective >>> 3) & 1)}`;
    } else if (regAddr === REG_CTL1) {
      ctl1Raw = word0;
    } else if (regAddr === REG_COR0) {
      cor0Raw = word0;
    } else if (regAddr === REG_COR1) {
      cor1Raw = word0;
    } else if (regAddr === REG_WBSTAR) {
      const startAddress = word0 & 0x1fff_ffff;
      const rsBits = (word0 >>> 30) & 0x3;
      const rsTsB = ((word0 >>> 29) & 1) === 1;
      const mbCharge = budget.chargeConfig(64);
      if (!mbCharge.ok) return mbCharge;
      multibootTargets.push({
        start_address: startAddress,
        rs_bits: rsBits,
        rs_ts_b: rsTsB,
      });
      decodedNote = `start=${hex32(startAddress)} rs=${String(rsBits)} rs_ts_b=${String(rsTsB)}`;
    }

    const pushedReg = pushRegisterWrite(regName, word0, decodedNote);
    if (!pushedReg.ok) return pushedReg;
  }

  const finalFlush = flushPendingDebugFrame();
  if (!finalFlush.ok) return finalFlush;

  // Inspect trailing bytes after DESYNC (within 'e' payload and appended after 'e').
  let trailingStart = pos;
  if (terminated) {
    while (trailingStart + 4 <= streamEnd) {
      const w = readXilinxWordAt(bytes, trailingStart, bitSwapped);
      if (w === XILINX_NOP_WORD || w === 0x0000_0000 || w === 0xffff_ffff) {
        trailingStart += 4;
      } else {
        break;
      }
    }
    if (trailingStart === streamEnd && streamEnd < bytes.length) {
      trailingStart = streamEnd;
    }
  } else if (streamEnd < bytes.length) {
    trailingStart = streamEnd;
  } else {
    trailingStart = bytes.length;
  }

  const trailingSlice = bytes.subarray(trailingStart);
  const trailingBytes = trailingSlice.length;
  let trailingPaddingOnly = true;
  for (let i = 0; i < trailingSlice.length; i++) {
    const b = trailingSlice[i]!;
    if (b !== 0x00 && b !== 0xff) {
      trailingPaddingOnly = false;
      break;
    }
  }

  const deviceInfo =
    idcode !== null
      ? lookupXilinx7Device(idcode)
      : { name: null, family: "unknown" as Xilinx7Family };
  const familyEstablished = deviceInfo.family !== "unknown";
  let hasIncompleteBram = false;

  const crcStatus: FpgaBitstreamMetadata["security"]["crc_status"] =
    crcPacketsSeen === 0
      ? "absent"
      : encrypted
        ? "present-unverified"
        : crcInvalidCount > 0
          ? "invalid"
          : crcValidCount > 0
            ? "valid"
            : "present-unverified";

  const ctl0ForAudit = ctl0Effective ?? ctl0Raw;
  const security: FpgaBitstreamMetadata["security"] = {
    encrypted,
    key_source: encrypted
      ? ctl0ForAudit === null
        ? "unknown"
        : ((ctl0ForAudit >>> 31) & 1) === 1
          ? "efuse"
          : "bbram"
      : "none",
    readback_security:
      ctl0ForAudit === null
        ? "unknown"
        : decodeSbits((ctl0ForAudit >>> 4) & 0x3),
    persist_enabled:
      ctl0ForAudit === null ? null : ((ctl0ForAudit >>> 3) & 1) === 1,
    config_fallback_disabled:
      ctl0ForAudit === null ? null : ((ctl0ForAudit >>> 10) & 1) === 1,
    icap_select:
      ctl0ForAudit === null
        ? null
        : ((ctl0ForAudit >>> 30) & 1) === 1
          ? "bottom"
          : "top",
    cbc_iv_present: cbcIvHex !== null,
    cbc_iv_hex: cbcIvHex,
    ctl0_raw: ctl0Raw,
    ctl1_raw: ctl1Raw,
    cor0_raw: cor0Raw,
    cor1_raw: cor1Raw,
    crc_status: crcStatus,
  };

  const regions: FpgaDecodedRegion[] = [];
  let bramRegionsExtracted = 0;
  let hasUnknownFarFrames = false;

  const pushTaggedFrameRegion = (
    regionPath: string,
    entries: Iterable<TaggedFrameRecord>,
    overwriteCount: number,
  ): Result<void, RegionDecodeFailure> => {
    const serialized = serializeTaggedFrames(entries, budget);
    if (!serialized.ok) return serialized;
    const regionLimitations: string[] = [];
    if (serialized.value.unknownAddressCount > 0) {
      hasUnknownFarFrames = true;
      const notice = `${String(serialized.value.unknownAddressCount)} frame(s) in ${regionPath} had unknown hardware FARs (bulk auto-increment or split FDRI without FAR/LOUT); each record sets bit 31 (0x80000000 | anchor_far) and carries a 1-based stream sequence tag.`;
      regionLimitations.push(notice);
      limitations.push(notice);
    }
    regions.push({
      path: regionPath,
      byteOffset: null,
      declaredSize: serialized.value.bytes.length,
      encrypted: false,
      limitations: regionLimitations,
      formatMetadata: {
        kind: "fpga-bitstream-entry",
        role: "fabric-frames",
        vendor: "xilinx",
        bram: null,
        has_parity_bits: false,
        parity_sha256: null,
        overwrite_count: overwriteCount,
      },
      bytes: serialized.value.bytes,
    });
    return ok(undefined);
  };

  if (!familyEstablished) {
    limitations.push(
      idcode !== null
        ? `Xilinx IDCODE ${hex32(idcode)} is not in the recognized 7-Series device table; family remains unknown and 7-Series 101-word frame and RAMB18 BRAM decoding were skipped.`
        : "Xilinx bitstream did not declare a recognized 7-Series IDCODE; family remains unknown and 7-Series 101-word frame and RAMB18 BRAM decoding were skipped.",
    );
  }

  if (encrypted) {
    limitations.push(
      "Xilinx 7-Series bitstream sets CTL0.DEC (AES decryption enabled); encrypted configuration payload is marked encrypted and is not decrypted or decoded into fabric or BRAM regions.",
    );
    if (!terminated) {
      limitations.push(
        "DESYNC command was not observed in plaintext because trailing configuration commands reside inside the encrypted stream.",
      );
    }
    if (encryptedPayloadBytes > 0) {
      regions.push({
        path: "encrypted/payload.bin",
        byteOffset:
          !bitSwapped && encryptedPayloadContiguous
            ? encryptedPayloadFirstOffset
            : null,
        declaredSize: encryptedPayloadBytes,
        encrypted: true,
        limitations: [
          "Encrypted Xilinx 7-Series FDRI ciphertext is not decrypted by REA.",
        ],
        formatMetadata: {
          kind: "fpga-bitstream-entry",
          role: "encrypted-payload",
          vendor: "xilinx",
          bram: null,
          has_parity_bits: false,
          parity_sha256: null,
          overwrite_count: 0,
        },
        bytes: new Uint8Array(0),
      });
    }
  } else if (familyEstablished) {
    if (clbFrames.size > 0) {
      const clbRes = pushTaggedFrameRegion(
        "frames/clb_logic.bin",
        clbFrames.values(),
        clbOverwriteCount,
      );
      if (!clbRes.ok) return clbRes;
    }

    if (cfgClbFrames.size > 0) {
      const cfgRes = pushTaggedFrameRegion(
        "frames/cfg_clb.bin",
        cfgClbFrames.values(),
        cfgClbOverwriteCount,
      );
      if (!cfgRes.ok) return cfgRes;
    }

    if (otherFrames.size > 0) {
      const otherRes = pushTaggedFrameRegion(
        "frames/other_frames.bin",
        otherFrames.values(),
        otherOverwriteCount,
      );
      if (!otherRes.ok) return otherRes;
    }

    if (unaddressedBramFrames.size > 0) {
      hasIncompleteBram = true;
      const unaddrRes = pushTaggedFrameRegion(
        "frames/bram_unaddressed.bin",
        unaddressedBramFrames.values(),
        0,
      );
      if (!unaddrRes.ok) return unaddrRes;
    }

    const sortedCols = [...bramColumns.values()].sort((a, b) => {
      if (a.half !== b.half) return a.half - b.half;
      if (a.row !== b.row) return a.row - b.row;
      return a.column - b.column;
    });
    for (const col of sortedCols) {
      const halfName = col.half === 0 ? "top" : "bottom";
      const rowStr = String(col.row).padStart(2, "0");
      const colStr = String(col.column).padStart(3, "0");
      const farBase = encodeXilinx7Far({
        blockType: 1,
        half: col.half,
        row: col.row,
        column: col.column,
        minor: 0,
      });

      let presentMinors = 0;
      for (let m = 0; m < XILINX7_BRAM_MINOR_FRAMES; m++) {
        if (col.frames.has(m)) presentMinors += 1;
      }

      if (presentMinors < XILINX7_BRAM_MINOR_FRAMES) {
        hasIncompleteBram = true;
        const partialPath = `frames/bram_partial_bt1_${halfName}_r${rowStr}_c${colStr}.bin`;
        const partialNotice = `Block Type 1 BRAM column bt1_${halfName}_r${rowStr}_c${colStr} observed only ${String(presentMinors)}/${String(XILINX7_BRAM_MINOR_FRAMES)} minor frame(s); RAMB18 de-swizzling was omitted so unwritten frames are not filled with zeros (observed frames preserved in ${partialPath}).`;
        limitations.push(partialNotice);
        const partialRecords: TaggedFrameRecord[] = [];
        for (const [minor, frameBytes] of col.frames) {
          const exactMinorFar = encodeXilinx7Far({
            blockType: 1,
            half: col.half,
            row: col.row,
            column: col.column,
            minor,
          });
          partialRecords.push({
            exactFar: exactMinorFar,
            sortFar: exactMinorFar,
            sortSeq: 0,
            bytes: frameBytes,
          });
        }
        const partialConcat = serializeTaggedFrames(partialRecords, budget);
        if (!partialConcat.ok) return partialConcat;
        regions.push({
          path: partialPath,
          byteOffset: null,
          declaredSize: partialConcat.value.bytes.length,
          encrypted: false,
          limitations: [partialNotice],
          formatMetadata: {
            kind: "fpga-bitstream-entry",
            role: "fabric-frames",
            vendor: "xilinx",
            bram: null,
            has_parity_bits: false,
            parity_sha256: null,
            overwrite_count: col.overwrites,
          },
          bytes: partialConcat.value.bytes,
        });
        continue;
      }

      for (let tile = 0; tile < XILINX7_BRAM_TILES_PER_FRAME; tile++) {
        for (const yIndex of [0, 1] as const) {
          if (!hasNonZeroXilinx7Ramb18(col.frames, tile, yIndex)) continue;
          const charged = budget.charge(
            XILINX7_RAMB18_DATA_BYTES + XILINX7_RAMB18_PARITY_BYTES,
          );
          if (!charged.ok) return charged;
          const decoded = decodeXilinx7Ramb18(col.frames, tile, yIndex);
          const tileStr = String(tile).padStart(2, "0");
          const hasParity = decoded.parityNonZeroBytes > 0;
          bramRegionsExtracted += 1;
          regions.push({
            path: `bram/bt1_${halfName}_r${rowStr}_c${colStr}_t${tileStr}_y${String(yIndex)}.bin`,
            byteOffset: null,
            declaredSize: decoded.data.length,
            encrypted: false,
            limitations: [],
            formatMetadata: {
              kind: "fpga-bitstream-entry",
              role: "bram-region",
              vendor: "xilinx",
              bram: {
                primitive: "ramb18",
                bank: null,
                slot: null,
                far_base: farBase,
                half: halfName,
                row: col.row,
                column: col.column,
                tile_index: tile,
                y_index: yIndex,
                non_zero_bytes: decoded.dataNonZeroBytes,
              },
              has_parity_bits: hasParity,
              parity_sha256: hasParity ? sha256Hex(decoded.parity) : null,
              overwrite_count: col.overwrites,
            },
            bytes: decoded.data,
          });
        }
      }
    }
  }

  if (trailingBytes > 0 && !trailingPaddingOnly) {
    const charged = budget.charge(trailingBytes);
    if (!charged.ok) return charged;
    const trailingCopy = new Uint8Array(trailingBytes);
    trailingCopy.set(trailingSlice);
    limitations.push(
      `${String(trailingBytes)} non-padding trailing byte(s) follow the Xilinx bitstream at offset ${String(trailingStart)} and are exposed as trailing/payload.bin.`,
    );
    regions.push({
      path: "trailing/payload.bin",
      byteOffset: trailingStart,
      declaredSize: trailingBytes,
      encrypted: false,
      limitations: [],
      formatMetadata: {
        kind: "fpga-bitstream-entry",
        role: "trailing-payload",
        vendor: "xilinx",
        bram: null,
        has_parity_bits: false,
        parity_sha256: null,
        overwrite_count: 0,
      },
      bytes: trailingCopy,
    });
  }

  if (!terminated && !encrypted) {
    limitations.push(
      "Xilinx 7-Series bitstream reached end of payload without a DESYNC command.",
    );
  }
  if (duplicateFarOverwrites > 0) {
    limitations.push(
      `${String(duplicateFarOverwrites)} duplicate FAR frame overwrite(s) occurred; decoded fabric and BRAM regions reflect last-write-wins hardware state.`,
    );
  }

  const registerWindow = boundedList(
    registerWrites,
    FPGA_INLINE_REGISTER_WRITES_LIMIT,
  );
  const overwrittenWindow = boundedList(
    overwrittenFarList,
    FPGA_INLINE_OVERWRITTEN_FARS_LIMIT,
  );
  const multibootWindow = boundedList(
    multibootTargets,
    FPGA_INLINE_MULTIBOOT_TARGETS_LIMIT,
  );

  const boot: FpgaBitstreamMetadata["boot"] = {
    multiboot_targets: [...multibootWindow.items],
    omitted_multiboot_targets: multibootWindow.omitted,
    iprog_triggered: iprogTriggered,
    warmboot: null,
    nosleep: null,
    freqrange: null,
  };

  const metadata: FpgaBitstreamMetadata = {
    kind: "fpga-bitstream",
    vendor: "xilinx",
    variant,
    family: deviceInfo.family,
    device_name: deviceInfo.name,
    idcode,
    bit_order: bitSwapped ? "bit-swapped" : "normal",
    sync_offset: syncOffset,
    header,
    comments: [],
    omitted_comments: 0,
    packet_summary: {
      total_packets: totalPackets,
      type1_packets: type1Packets,
      type2_packets: type2Packets,
      nop_packets: nopPackets,
      register_writes: [...registerWindow.items],
      omitted_register_writes: registerWindow.omitted,
    },
    frames: {
      frame_bytes: familyEstablished ? XILINX7_FRAME_BYTES : null,
      total_frames: totalFrames,
      clb_frames: clbFramesCount,
      bram_frames: bramFramesCount,
      cfg_clb_frames: cfgClbFramesCount,
      other_frames: otherFramesCount,
      duplicate_far_overwrites: duplicateFarOverwrites,
      overwritten_fars: [...overwrittenWindow.items],
      omitted_overwritten_fars: overwrittenWindow.omitted,
      cram_geometry: null,
      bram_geometry: null,
      bram_regions_extracted: bramRegionsExtracted,
    },
    security,
    boot,
    terminated,
    trailing_bytes: trailingBytes,
    trailing_padding_only: trailingPaddingOnly,
  };

  const normalizedConfig: FpgaNormalizedConfig = {
    vendor: "xilinx",
    family: deviceInfo.family,
    device_name: deviceInfo.name,
    idcode,
    security,
    boot,
    registers: registerWrites,
    cram_geometry: null,
    bram_geometry: null,
  };

  const complete =
    terminated &&
    !encrypted &&
    familyEstablished &&
    !unestablishedFamilySkippedFrames &&
    !hasIncompleteBram &&
    !hasUnknownFarFrames &&
    crcInvalidCount === 0 &&
    (trailingBytes === 0 || trailingPaddingOnly) &&
    !unalignedFdriLimitationAdded &&
    !nonSequentialBramLimitationAdded;

  return ok({
    metadata,
    normalizedConfig,
    regions,
    limitations,
    complete,
  });
};
