import { readUint32At } from "../binaryContainer.js";

/** Supported FPGA bitstream vendor families in P0. */
export type FpgaBitstreamVendor = "xilinx" | "lattice";

/** Concrete bitstream container and encoding variants recognized from prefix bytes. */
export type FpgaBitstreamVariant =
  | "xilinx-7series-bit"
  | "xilinx-7series-bin"
  | "lattice-ice40-bin";

/**
 * 13-byte fixed preamble of Xilinx `.bit` TLV headers (`00 09 0F F0 ... 00 00 01`)
 * immediately followed by key `'a'` (`0x61`) for the design name field.
 */
export const XILINX_BIT_HEADER_MAGIC: readonly number[] = [
  0x00, 0x09, 0x0f, 0xf0, 0x0f, 0xf0, 0x0f, 0xf0, 0x0f, 0xf0, 0x00, 0x00, 0x01,
];

/** Xilinx 7-Series 32-bit big-endian configuration sync word. */
export const XILINX_SYNC_WORD = 0xaa99_5566;

/** Per-byte bit-reversed Xilinx 7-Series sync word used in SPI/BPI flash `.bin` images. */
export const XILINX_SYNC_WORD_SWAPPED = 0x5599_aa66;

/** Lattice iCE40 4-byte configuration sync preamble (`7E AA 99 7E`). */
export const ICE40_SYNC_WORD = 0x7eaa_997e;

const XILINX_BUS_WIDTH_SYNC = 0x0000_00bb;
const XILINX_BUS_WIDTH_DETECT = 0x1122_0044;
const XILINX_BUS_WIDTH_SYNC_SWAPPED = 0x0000_00dd;
const XILINX_BUS_WIDTH_DETECT_SWAPPED = 0x8844_0022;
const XILINX_MAX_PREFIX_SYNC_SCAN_BYTES = 512;
const ICE40_MAX_PREFIX_SYNC_SCAN_BYTES = 4096;

/** Precomputed 256-entry per-byte bit-reversal lookup table for bit-swapped Xilinx `.bin` streams. */
const BIT_REVERSE_TABLE: Readonly<Uint8Array> = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let v = i;
    let r = 0;
    for (let bit = 0; bit < 8; bit++) {
      r = (r << 1) | (v & 1);
      v >>>= 1;
    }
    table[i] = r;
  }
  return table;
})();

/** Reverse bit order within one octet (`bit 0 <-> bit 7`). */
export const bitReverseByte = (value: number): number =>
  BIT_REVERSE_TABLE[value & 0xff]!;

/** Read one 32-bit big-endian word, reversing bits per byte when `bitSwapped` is true. */
export const readXilinxWordAt = (
  bytes: Uint8Array,
  offset: number,
  bitSwapped: boolean,
): number => {
  if (!bitSwapped) return readUint32At(bytes, offset, false);
  return (
    ((bitReverseByte(bytes[offset]!) << 24) |
      (bitReverseByte(bytes[offset + 1]!) << 16) |
      (bitReverseByte(bytes[offset + 2]!) << 8) |
      bitReverseByte(bytes[offset + 3]!)) >>>
    0
  );
};

const isXilinxLeadingWord = (word: number, swapped: boolean): boolean => {
  if (word === 0xffff_ffff || word === 0x0000_0000) return true;
  if (swapped) {
    return (
      word === XILINX_BUS_WIDTH_SYNC_SWAPPED ||
      word === XILINX_BUS_WIDTH_DETECT_SWAPPED
    );
  }
  return word === XILINX_BUS_WIDTH_SYNC || word === XILINX_BUS_WIDTH_DETECT;
};

/**
 * Check whether the word immediately following `0xAA995566` is a plausible
 * Xilinx 7-Series Type 1 packet header (NOP or valid 5-bit register Read/Write).
 */
const isPlausibleXilinxPacketHeader = (word: number): boolean => {
  const packetType = (word >>> 29) & 0x7;
  if (packetType !== 1) return false;
  const opcode = (word >>> 27) & 0x3;
  const reserved = (word >>> 11) & 0x3;
  if (reserved !== 0) return false;
  if (opcode === 0) return word === 0x2000_0000;
  if (opcode !== 1 && opcode !== 2) return false;
  const regAddr = (word >>> 13) & 0x3fff;
  return regAddr <= 0x1f;
};

const isXilinx7BitHeader = (prefix: Uint8Array): boolean => {
  if (prefix.length < XILINX_BIT_HEADER_MAGIC.length + 1) return false;
  for (let i = 0; i < XILINX_BIT_HEADER_MAGIC.length; i++) {
    if (prefix[i] !== XILINX_BIT_HEADER_MAGIC[i]) return false;
  }
  return prefix[XILINX_BIT_HEADER_MAGIC.length] === 0x61; // 'a'
};

const isXilinx7RawBin = (prefix: Uint8Array): boolean => {
  const limit = Math.min(prefix.length, XILINX_MAX_PREFIX_SYNC_SCAN_BYTES);
  if (limit < 8) return false;
  for (let offset = 0; offset + 8 <= limit; offset += 4) {
    const raw = readUint32At(prefix, offset, false);
    if (raw === XILINX_SYNC_WORD) {
      const next = readXilinxWordAt(prefix, offset + 4, false);
      return isPlausibleXilinxPacketHeader(next);
    }
    if (raw === XILINX_SYNC_WORD_SWAPPED) {
      const next = readXilinxWordAt(prefix, offset + 4, true);
      return isPlausibleXilinxPacketHeader(next);
    }
    if (!isXilinxLeadingWord(raw, false) && !isXilinxLeadingWord(raw, true)) {
      return false;
    }
  }
  return false;
};

const ICE40_VALID_FIRST_COMMANDS = new Set([
  0x01, 0x11, 0x51, 0x62, 0x72, 0x82, 0x92,
]);

const isLatticeIce40Bin = (prefix: Uint8Array): boolean => {
  const limit = Math.min(prefix.length, ICE40_MAX_PREFIX_SYNC_SCAN_BYTES);
  if (limit < 5) return false;
  let pos = 0;
  // Optional IceStorm comment block(s): `0xFF 0x00 ... 0x00 0xFF` or `0xFF`/`0x00` fill.
  while (pos + 4 <= limit) {
    if (readUint32At(prefix, pos, false) === ICE40_SYNC_WORD) {
      const nextCmd = prefix[pos + 4];
      return nextCmd !== undefined && ICE40_VALID_FIRST_COMMANDS.has(nextCmd);
    }
    const b0 = prefix[pos]!;
    if (b0 === 0xff && pos + 1 < limit && prefix[pos + 1] === 0x00) {
      // Advance through comment payload until `0x00 0xFF` terminator.
      pos += 2;
      let closed = false;
      while (pos + 1 < limit) {
        if (prefix[pos] === 0x00 && prefix[pos + 1] === 0xff) {
          pos += 2;
          closed = true;
          break;
        }
        pos += 1;
      }
      if (!closed) return false;
      continue;
    }
    if (b0 === 0xff || b0 === 0x00) {
      pos += 1;
      continue;
    }
    return false;
  }
  return false;
};

/** Recognize a Xilinx 7-Series (`.bit` / `.bin`) or Lattice iCE40 (`.bin`) bitstream from leading bytes. */
export const recognizeFpgaBitstreamPrefix = (
  prefix: Uint8Array,
): FpgaBitstreamVariant | undefined => {
  if (isXilinx7BitHeader(prefix)) return "xilinx-7series-bit";
  if (isXilinx7RawBin(prefix)) return "xilinx-7series-bin";
  if (isLatticeIce40Bin(prefix)) return "lattice-ice40-bin";
  return undefined;
};

/** Whether leading bytes match an admitted FPGA bitstream signature. */
export const hasFpgaBitstreamPrefix = (prefix: Uint8Array): boolean =>
  recognizeFpgaBitstreamPrefix(prefix) !== undefined;
