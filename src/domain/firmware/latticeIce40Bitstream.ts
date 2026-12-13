import { readUint32At } from "../binaryContainer.js";
import { boundedList } from "../boundedList.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import {
  FPGA_INLINE_COMMENTS_LIMIT,
  FPGA_INLINE_MULTIBOOT_TARGETS_LIMIT,
  FPGA_INLINE_REGISTER_WRITES_LIMIT,
  type FpgaBitstreamMetadata,
} from "../formatMetadata/fpgaBitstreamMetadata.js";
import { ICE40_SYNC_WORD } from "./fpgaBitstreamRecognition.js";
import type { RegionDecodeFailure } from "./regionDecoder.js";
import type {
  FpgaDecodedRegion,
  FpgaExpansionBudget,
  FpgaNormalizedConfig,
  VendorParsedFpgaBitstream,
} from "./xilinx7Bitstream.js";

/** Each Lattice iCE40 EBR (SB_RAM40_4K) block is 256 x 16-bit words = 512 bytes. */
export const ICE40_EBR_BYTES = 512;
const ICE40_EBR_ROWS = 256;
const ICE40_EBR_WIDTH_BITS = 16;
const ICE40_BANK_COUNT = 4;
const ICE40_MULTIBOOT_SLOT_BYTES = 32;
const ICE40_MULTIBOOT_MAX_SLOTS = 5;

/** CRC-16-CCITT (poly 0x1021, init 0xFFFF, no zero padding) matching IceStorm `icepack.cc`. */
export const updateIce40Crc16 = (crc: number, byte: number): number => {
  let next = crc & 0xffff;
  for (let i = 7; i >= 0; i--) {
    const bit = ((next >>> 15) ^ ((byte >>> i) & 1)) & 1;
    next = ((next << 1) ^ (bit !== 0 ? 0x1021 : 0)) & 0xffff;
  }
  return next;
};

const ICE40_DEVICES: readonly {
  readonly cramWidth: number;
  readonly cramHeight: number;
  readonly name: string;
}[] = [
  { cramWidth: 182, cramHeight: 80, name: "iCE40LP384" },
  { cramWidth: 332, cramHeight: 144, name: "iCE40HX1K/LP1K" },
  { cramWidth: 872, cramHeight: 272, name: "iCE40HX8K/LP8K" },
  { cramWidth: 692, cramHeight: 336, name: "iCE40UP5K" },
  { cramWidth: 692, cramHeight: 176, name: "iCE40U4K" },
  { cramWidth: 656, cramHeight: 176, name: "iCE40LM4K" },
];

const lookupIce40Device = (width: number, height: number): string | null =>
  ICE40_DEVICES.find(
    (entry) => entry.cramWidth === width && entry.cramHeight === height,
  )?.name ?? null;

const registerWriteBudgetBytes = (
  register: string,
  decoded: string | null,
): number => 64 + register.length * 2 + (decoded?.length ?? 4) * 2;

const inspectTrailingBytes = (
  bytes: Uint8Array,
  start: number,
  end: number,
): {
  readonly trailingRawLength: number;
  readonly trailingStart: number;
  readonly trailingNonPadSlice: Uint8Array;
  readonly trailingPaddingOnly: boolean;
} => {
  const safeStart = Math.min(start, end);
  let trailingStart = safeStart;
  while (
    trailingStart < end &&
    (bytes[trailingStart] === 0x00 || bytes[trailingStart] === 0xff)
  ) {
    trailingStart += 1;
  }
  const trailingRawLength = end - safeStart;
  const trailingNonPadSlice = bytes.subarray(trailingStart, end);
  return {
    trailingRawLength,
    trailingStart,
    trailingNonPadSlice,
    trailingPaddingOnly: trailingNonPadSlice.length === 0,
  };
};

/** Zero-allocation check for whether one iCE40 EBR slot holds any non-zero byte. */
const hasNonZeroIce40EbrSlot = (
  bankData: Uint8Array,
  bankWidthBytes: number,
  bankHeight: number,
  slot: number,
): boolean => {
  const rows = Math.min(ICE40_EBR_ROWS, bankHeight);
  const slotByteOffset = slot * 2;
  for (let y = 0; y < rows; y++) {
    const rowBase = y * bankWidthBytes + slotByteOffset;
    if ((bankData[rowBase] ?? 0) !== 0 || (bankData[rowBase + 1] ?? 0) !== 0) {
      return true;
    }
  }
  return false;
};

/**
 * Unpack one 512-byte EBR block (`slot`, 16 bits wide x 256 rows tall) from a
 * Lattice iCE40 BRAM bank bit matrix using the IceStorm `BramIndexConverter`
 * mapping (16-bit little-endian word order).
 */
export const unpackIce40EbrSlot = (
  bankData: Uint8Array,
  bankWidthBytes: number,
  bankHeight: number,
  slot: number,
): { readonly bytes: Uint8Array; readonly nonZeroBytes: number } => {
  const out = new Uint8Array(ICE40_EBR_BYTES);
  const rows = Math.min(ICE40_EBR_ROWS, bankHeight);
  const slotByteOffset = slot * 2;
  let nonZeroBytes = 0;

  for (let y = 0; y < rows; y++) {
    const rowBase = y * bankWidthBytes + slotByteOffset;
    const hiByte = bankData[rowBase] ?? 0;
    const loByte = bankData[rowBase + 1] ?? 0;
    out[y * 2] = loByte;
    out[y * 2 + 1] = hiByte;
    if (loByte !== 0) nonZeroBytes += 1;
    if (hiByte !== 0) nonZeroBytes += 1;
  }

  return { bytes: out, nonZeroBytes };
};

/**
 * Exact inverse of `unpackIce40EbrSlot`: pack a 512-byte EBR memory image into
 * `bankData` (width `bankWidthBytes`, 256 rows) at `slot`.
 */
export const packIce40EbrSlot = (
  bankData: Uint8Array,
  bankWidthBytes: number,
  slot: number,
  ebrBytes: Uint8Array,
): void => {
  const slotByteOffset = slot * 2;
  const rows = Math.min(ICE40_EBR_ROWS, Math.floor(ebrBytes.length / 2));
  for (let y = 0; y < rows; y++) {
    const loByte = ebrBytes[y * 2] ?? 0;
    const hiByte = ebrBytes[y * 2 + 1] ?? 0;
    const rowBase = y * bankWidthBytes + slotByteOffset;
    bankData[rowBase] = hiByte;
    bankData[rowBase + 1] = loByte;
  }
};

interface Ice40BankBuffer {
  widthBits: number;
  height: number;
  data: Uint8Array;
  /** Maximum bit width explicitly written to each row by configuration chunks. */
  rowObservedWidth: Uint16Array;
}

const ensureBankBuffer = (
  banks: (Ice40BankBuffer | undefined)[],
  bank: number,
  widthBits: number,
  requiredHeight: number,
  budget: FpgaExpansionBudget,
): Result<Ice40BankBuffer, RegionDecodeFailure> => {
  const existing = banks[bank];
  if (
    existing !== undefined &&
    existing.widthBits >= widthBits &&
    existing.height >= requiredHeight
  ) {
    return ok(existing);
  }
  const nextWidthBits = Math.max(existing?.widthBits ?? 0, widthBits);
  const nextHeight = Math.max(existing?.height ?? 0, requiredHeight);
  const nextRowBytes = Math.ceil(nextWidthBits / 8);
  const nextTotalBytes = nextRowBytes * nextHeight;
  const oldTotalBytes = existing?.data.length ?? 0;
  const nextMaskBytes = nextHeight * 2;
  const oldMaskBytes = existing?.rowObservedWidth.byteLength ?? 0;
  const delta =
    Math.max(0, nextTotalBytes - oldTotalBytes) +
    Math.max(0, nextMaskBytes - oldMaskBytes);
  const charged = budget.charge(delta);
  if (!charged.ok) return charged;

  const nextData = new Uint8Array(nextTotalBytes);
  const nextObservedWidth = new Uint16Array(nextHeight);
  if (existing !== undefined) {
    const oldRowBytes = Math.ceil(existing.widthBits / 8);
    for (let y = 0; y < existing.height; y++) {
      nextData.set(
        existing.data.subarray(y * oldRowBytes, (y + 1) * oldRowBytes),
        y * nextRowBytes,
      );
    }
    nextObservedWidth.set(existing.rowObservedWidth);
  }
  const updated: Ice40BankBuffer = {
    widthBits: nextWidthBits,
    height: nextHeight,
    data: nextData,
    rowObservedWidth: nextObservedWidth,
  };
  banks[bank] = updated;
  return ok(updated);
};

interface Ice40MultibootSlot {
  readonly slotIndex: number;
  readonly bootAddress: number;
  readonly coldboot: boolean;
}

/**
 * Parse an IceStorm `icemulti` 32-byte MultiBoot vector slot at `offset`:
 * `7E AA 99 7E` + `92 00 <flags>` + `44 <spiCmd> <addr23..16> <addr15..8> <addr7..0>` + `82 00 00` + `01 08`.
 */
const tryParseMultibootSlot = (
  bytes: Uint8Array,
  offset: number,
  slotIndex: number,
): Ice40MultibootSlot | undefined => {
  if (offset + 17 > bytes.length) return undefined;
  if (readUint32At(bytes, offset, false) !== ICE40_SYNC_WORD) return undefined;
  let pos = offset + 4;
  let bootAddress: number | null = null;
  let coldboot = false;
  let reboot = false;
  const slotEnd = Math.min(bytes.length, offset + ICE40_MULTIBOOT_SLOT_BYTES);

  while (pos < slotEnd && !reboot) {
    const cmd = bytes[pos]!;
    const len = cmd & 0x0f;
    if (len > 4 || pos + 1 + len > slotEnd) return undefined;
    let payload = 0;
    for (let i = 0; i < len; i++) {
      payload = ((payload << 8) | bytes[pos + 1 + i]!) >>> 0;
    }
    pos += 1 + len;
    switch (cmd & 0xf0) {
      case 0x90:
        coldboot = (payload & 0x10) !== 0;
        break;
      case 0x40:
        // 4-byte payload: [31:24] SPI read opcode (typically 0x03), [23:0] 24-bit flash address.
        bootAddress = payload & 0x00ff_ffff;
        break;
      case 0x80:
        break;
      case 0x00:
        if (payload === 0x08) reboot = true;
        else return undefined;
        break;
      default:
        return undefined;
    }
  }
  if (!reboot || bootAddress === null) return undefined;
  return { slotIndex, bootAddress, coldboot };
};

/** Parse a Lattice iCE40 binary bitstream (single image or `icemulti` MultiBoot container). */
export const parseLatticeIce40Bitstream = (
  bytes: Uint8Array,
  budget: FpgaExpansionBudget,
): Result<VendorParsedFpgaBitstream, RegionDecodeFailure> => {
  // Check for an `icemulti` MultiBoot header table (1..5 x 32-byte jump slots starting at offset 0).
  const multibootSlots: Ice40MultibootSlot[] = [];
  for (let slot = 0; slot < ICE40_MULTIBOOT_MAX_SLOTS; slot++) {
    const parsedSlot = tryParseMultibootSlot(
      bytes,
      slot * ICE40_MULTIBOOT_SLOT_BYTES,
      slot,
    );
    if (parsedSlot === undefined) break;
    multibootSlots.push(parsedSlot);
  }

  let parseStart = 0;
  let primaryEndBound = bytes.length;
  const secondarySlotTargets: {
    readonly slotIndex: number;
    readonly offset: number;
  }[] = [];

  if (multibootSlots.length > 0) {
    const tableEnd = multibootSlots.length * ICE40_MULTIBOOT_SLOT_BYTES;
    const inFileOffsets = [
      ...new Set(
        multibootSlots
          .map((s) => s.bootAddress)
          .filter((addr) => addr >= tableEnd && addr < bytes.length),
      ),
    ].sort((a, b) => a - b);

    if (inFileOffsets.length === 0) {
      // Pure MultiBoot jump-header stub with no embedded sub-bitstreams in this file.
      const targets = multibootSlots.map((s) => ({
        start_address: s.bootAddress,
        rs_bits: s.slotIndex & 0x3,
        rs_ts_b: s.coldboot,
      }));
      const mbCharge = budget.chargeConfig(targets.length * 64);
      if (!mbCharge.ok) return mbCharge;
      const mbWindow = boundedList(
        targets,
        FPGA_INLINE_MULTIBOOT_TARGETS_LIMIT,
      );
      const trailingInfo = inspectTrailingBytes(bytes, tableEnd, bytes.length);
      const stubRegions: FpgaDecodedRegion[] = [];
      const stubLimitations: string[] = [
        "Lattice iCE40 MultiBoot header table contains no in-file sub-bitstream payloads.",
      ];
      if (!trailingInfo.trailingPaddingOnly) {
        const trailingCharge = budget.charge(
          trailingInfo.trailingNonPadSlice.length,
        );
        if (!trailingCharge.ok) return trailingCharge;
        const trailingCopy = new Uint8Array(
          trailingInfo.trailingNonPadSlice.length,
        );
        trailingCopy.set(trailingInfo.trailingNonPadSlice);
        stubLimitations.push(
          `${String(trailingCopy.length)} non-padding trailing byte(s) follow the Lattice iCE40 MultiBoot table at offset ${String(trailingInfo.trailingStart)} and are exposed as trailing/payload.bin.`,
        );
        stubRegions.push({
          path: "trailing/payload.bin",
          byteOffset: trailingInfo.trailingStart,
          declaredSize: trailingCopy.length,
          encrypted: false,
          limitations: [],
          formatMetadata: {
            kind: "fpga-bitstream-entry",
            role: "trailing-payload",
            vendor: "lattice",
            bram: null,
            has_parity_bits: false,
            parity_sha256: null,
            overwrite_count: 0,
          },
          bytes: trailingCopy,
        });
      }
      const security: FpgaBitstreamMetadata["security"] = {
        encrypted: false,
        key_source: "none",
        readback_security: "unknown",
        persist_enabled: null,
        config_fallback_disabled: null,
        icap_select: null,
        cbc_iv_present: false,
        cbc_iv_hex: null,
        ctl0_raw: null,
        ctl1_raw: null,
        cor0_raw: null,
        cor1_raw: null,
        crc_status: "absent",
      };
      const boot: FpgaBitstreamMetadata["boot"] = {
        multiboot_targets: [...mbWindow.items],
        omitted_multiboot_targets: mbWindow.omitted,
        iprog_triggered: true,
        warmboot: "enabled",
        nosleep: null,
        freqrange: null,
      };
      const metadata: FpgaBitstreamMetadata = {
        kind: "fpga-bitstream",
        vendor: "lattice",
        variant: "lattice-ice40-bin",
        family: "ice40",
        device_name: null,
        idcode: null,
        bit_order: "normal",
        sync_offset: 0,
        header: null,
        comments: [],
        omitted_comments: 0,
        packet_summary: {
          total_packets: multibootSlots.length * 4,
          type1_packets: 0,
          type2_packets: 0,
          nop_packets: 0,
          register_writes: [],
          omitted_register_writes: 0,
        },
        frames: {
          frame_bytes: null,
          total_frames: 0,
          clb_frames: 0,
          bram_frames: 0,
          cfg_clb_frames: 0,
          other_frames: 0,
          duplicate_far_overwrites: 0,
          overwritten_fars: [],
          omitted_overwritten_fars: 0,
          cram_geometry: null,
          bram_geometry: null,
          bram_regions_extracted: 0,
        },
        security,
        boot,
        terminated: true,
        trailing_bytes: trailingInfo.trailingPaddingOnly
          ? trailingInfo.trailingRawLength
          : trailingInfo.trailingNonPadSlice.length,
        trailing_padding_only: trailingInfo.trailingPaddingOnly,
      };
      return ok({
        metadata,
        normalizedConfig: {
          vendor: "lattice",
          family: "ice40",
          device_name: null,
          idcode: null,
          security,
          boot,
          registers: [],
          cram_geometry: null,
          bram_geometry: null,
        },
        regions: stubRegions,
        limitations: stubLimitations,
        complete: false,
      });
    }

    parseStart = inFileOffsets[0]!;
    if (inFileOffsets.length > 1) {
      primaryEndBound = inFileOffsets[1]!;
      for (const offset of inFileOffsets.slice(1)) {
        const owner = multibootSlots.find((s) => s.bootAddress === offset);
        secondarySlotTargets.push({
          slotIndex: owner?.slotIndex ?? 0,
          offset,
        });
      }
    }
  }

  // 1. Parse optional leading comment block(s) (`0xFF 0x00 ... 0x00 0xFF`) and find `7E AA 99 7E`.
  const comments: string[] = [];
  let pos = parseStart;
  let syncOffset = -1;

  while (pos + 4 <= primaryEndBound) {
    if (readUint32At(bytes, pos, false) === ICE40_SYNC_WORD) {
      syncOffset = pos;
      break;
    }
    const b0 = bytes[pos]!;
    if (b0 === 0xff && pos + 1 < primaryEndBound && bytes[pos + 1] === 0x00) {
      pos += 2;
      let lineStart = pos;
      let closed = false;
      while (pos + 1 < primaryEndBound) {
        if (bytes[pos] === 0x00 && bytes[pos + 1] === 0xff) {
          if (pos > lineStart) {
            const decoded = decodeUtf8PreservingBomOrNull(
              bytes.subarray(lineStart, pos),
            );
            if (decoded === null) {
              return err({
                kind: "malformed",
                message: `byte offset ${String(lineStart)}: Lattice iCE40 comment is not valid UTF-8`,
              });
            }
            const commentCharge = budget.charge(pos - lineStart + 4);
            if (!commentCharge.ok) return commentCharge;
            comments.push(decoded);
          }
          pos += 2;
          closed = true;
          break;
        }
        if (bytes[pos] === 0x00) {
          if (pos > lineStart) {
            const decoded = decodeUtf8PreservingBomOrNull(
              bytes.subarray(lineStart, pos),
            );
            if (decoded === null) {
              return err({
                kind: "malformed",
                message: `byte offset ${String(lineStart)}: Lattice iCE40 comment is not valid UTF-8`,
              });
            }
            const commentCharge = budget.charge(pos - lineStart + 4);
            if (!commentCharge.ok) return commentCharge;
            comments.push(decoded);
          }
          lineStart = pos + 1;
        }
        pos += 1;
      }
      if (!closed) {
        return err({
          kind: "truncated",
          message:
            "Lattice iCE40 comment section is missing 0x00 0xFF terminator",
          extent: {
            availableBytes: bytes.length,
            requiredBytes: bytes.length + 2,
          },
        });
      }
      continue;
    }
    if (b0 === 0xff || b0 === 0x00) {
      pos += 1;
      continue;
    }
    return err({
      kind: "malformed",
      message: `byte offset ${String(pos)}: unexpected byte 0x${b0.toString(16)} before Lattice iCE40 preamble`,
    });
  }

  if (syncOffset < 0) {
    return err({
      kind: "malformed",
      message: "Lattice iCE40 sync preamble (7E AA 99 7E) not found",
    });
  }

  // Feed sync preamble bytes into running CRC state (reset happens at 0x01 0x05).
  let crc = 0;
  pos = syncOffset;
  const readByte = (): Result<number, RegionDecodeFailure> => {
    if (pos >= primaryEndBound) {
      return err({
        kind: "truncated",
        message: `Lattice iCE40 bitstream ended unexpectedly at offset ${String(pos)}`,
        extent: { availableBytes: bytes.length, requiredBytes: pos + 1 },
      });
    }
    const byte = bytes[pos]!;
    pos += 1;
    crc = updateIce40Crc16(crc, byte);
    return ok(byte);
  };

  for (let i = 0; i < 4; i++) {
    const b = readByte();
    if (!b.ok) return b;
  }

  let currentBank = 0;
  let currentWidth = 0;
  let currentHeight = 0;
  let currentOffset = 0;
  let cramWidth = 0;
  let cramHeight = 0;
  let bramWidth = 0;
  let bramHeight = 0;
  let cramChunkCount = 0;
  let bramChunkCount = 0;
  let totalCommands = multibootSlots.length * 4;
  let wakeup = false;
  let crcStatus: FpgaBitstreamMetadata["security"]["crc_status"] = "absent";
  let freqrange: "low" | "medium" | "high" | null = null;
  let warmboot: "enabled" | "disabled" | null = null;
  let nosleep: "enabled" | "disabled" | null = null;

  const cramBanks: (Ice40BankBuffer | undefined)[] = [
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  const bramBanks: (Ice40BankBuffer | undefined)[] = [
    undefined,
    undefined,
    undefined,
    undefined,
  ];

  const registerWrites: {
    readonly register: string;
    readonly value: number;
    readonly decoded: string | null;
  }[] = [];
  const limitations: string[] = [];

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

  if (multibootSlots.length > 0) {
    const mbCharge = budget.chargeConfig(multibootSlots.length * 64);
    if (!mbCharge.ok) return mbCharge;
  }
  for (const s of multibootSlots) {
    const pushed = pushRegisterWrite(
      `MULTIBOOT_SLOT_${String(s.slotIndex)}`,
      s.bootAddress,
      `start=0x${s.bootAddress.toString(16).padStart(6, "0")} coldboot=${String(s.coldboot)}`,
    );
    if (!pushed.ok) return pushed;
  }

  const readBankPayload = (
    kind: "CRAM" | "BRAM",
    banks: (Ice40BankBuffer | undefined)[],
  ): Result<void, RegionDecodeFailure> => {
    if (currentBank < 0 || currentBank >= ICE40_BANK_COUNT) {
      return err({
        kind: "malformed",
        message: `byte offset ${String(pos)}: Lattice iCE40 ${kind} bank index ${String(currentBank)} is out of range 0..3`,
      });
    }
    if (currentWidth <= 0 || currentHeight <= 0) {
      return err({
        kind: "malformed",
        message: `byte offset ${String(pos)}: Lattice iCE40 ${kind} chunk has zero width (${String(currentWidth)}) or height (${String(currentHeight)})`,
      });
    }
    const totalBits = currentWidth * currentHeight;
    if (totalBits % 8 !== 0) {
      return err({
        kind: "malformed",
        message: `byte offset ${String(pos)}: Lattice iCE40 ${kind} chunk size ${String(currentWidth)}x${String(currentHeight)} (${String(totalBits)} bits) is not byte-aligned`,
      });
    }
    const byteCount = totalBits / 8;
    if (pos + byteCount + 2 > primaryEndBound) {
      return err({
        kind: "truncated",
        message: `Lattice iCE40 ${kind} bank ${String(currentBank)} declares ${String(byteCount)} payload bytes plus 2-byte terminator at offset ${String(pos)}, exceeding image extent ${String(primaryEndBound)}`,
        extent: {
          availableBytes: primaryEndBound,
          requiredBytes: pos + byteCount + 2,
        },
      });
    }
    const bankBufResult = ensureBankBuffer(
      banks,
      currentBank,
      currentWidth,
      currentOffset + currentHeight,
      budget,
    );
    if (!bankBufResult.ok) return bankBufResult;
    const bankBuf = bankBufResult.value;
    const dstRowBytes = Math.ceil(bankBuf.widthBits / 8);

    for (let y = 0; y < currentHeight; y++) {
      const rowIdx = currentOffset + y;
      if (bankBuf.rowObservedWidth[rowIdx]! < currentWidth) {
        bankBuf.rowObservedWidth[rowIdx] = Math.min(0xffff, currentWidth);
      }
    }

    if (currentWidth % 8 === 0) {
      const srcRowBytes = currentWidth / 8;
      for (let y = 0; y < currentHeight; y++) {
        const dstRowStart = (currentOffset + y) * dstRowBytes;
        for (let bx = 0; bx < srcRowBytes; bx++) {
          const byte = bytes[pos]!;
          pos += 1;
          crc = updateIce40Crc16(crc, byte);
          bankBuf.data[dstRowStart + bx] = byte;
        }
      }
    } else {
      for (let i = 0; i < byteCount; i++) {
        const byte = bytes[pos]!;
        pos += 1;
        crc = updateIce40Crc16(crc, byte);
        for (let j = 0; j < 8; j++) {
          const bitIndex = i * 8 + j;
          const x = bitIndex % currentWidth;
          const y = Math.floor(bitIndex / currentWidth) + currentOffset;
          const bit = (byte >>> (7 - j)) & 1;
          const dstIndex = y * dstRowBytes + (x >>> 3);
          const mask = 1 << (7 - (x & 7));
          if (bit !== 0) bankBuf.data[dstIndex]! |= mask;
          else bankBuf.data[dstIndex]! &= ~mask;
        }
      }
    }

    const endHi = readByte();
    if (!endHi.ok) return endHi;
    const endLo = readByte();
    if (!endLo.ok) return endLo;
    const endToken = (endHi.value << 8) | endLo.value;
    if (endToken !== 0) {
      return err({
        kind: "malformed",
        message: `byte offset ${String(pos - 2)}: expected 0x0000 terminator after Lattice iCE40 ${kind} data, got 0x${endToken.toString(16).padStart(4, "0")}`,
      });
    }
    return ok(undefined);
  };

  while (!wakeup && pos < primaryEndBound) {
    const cmdStart = pos;
    const cmdByteRes = readByte();
    if (!cmdByteRes.ok) return cmdByteRes;
    const cmdByte = cmdByteRes.value;
    const payloadLen = cmdByte & 0x0f;
    if (payloadLen > 4) {
      return err({
        kind: "malformed",
        message: `byte offset ${String(cmdStart)}: Lattice iCE40 command 0x${cmdByte.toString(16)} declares invalid payload length ${String(payloadLen)}`,
      });
    }
    let payload = 0;
    for (let i = 0; i < payloadLen; i++) {
      const pb = readByte();
      if (!pb.ok) return pb;
      payload = ((payload << 8) | pb.value) >>> 0;
    }
    totalCommands += 1;

    switch (cmdByte & 0xf0) {
      case 0x00:
        switch (payload) {
          case 0x01: {
            cramWidth = Math.max(cramWidth, currentWidth);
            cramHeight = Math.max(cramHeight, currentOffset + currentHeight);
            const readRes = readBankPayload("CRAM", cramBanks);
            if (!readRes.ok) return readRes;
            cramChunkCount += 1;
            break;
          }
          case 0x03: {
            bramWidth = Math.max(bramWidth, currentWidth);
            bramHeight = Math.max(bramHeight, currentOffset + currentHeight);
            const readRes = readBankPayload("BRAM", bramBanks);
            if (!readRes.ok) return readRes;
            bramChunkCount += 1;
            break;
          }
          case 0x05:
            crc = 0xffff;
            break;
          case 0x06: {
            wakeup = true;
            const pushed = pushRegisterWrite("WAKEUP", 0x06, "wakeup");
            if (!pushed.ok) return pushed;
            break;
          }
          default:
            return err({
              kind: "malformed",
              message: `byte offset ${String(cmdStart)}: unknown Lattice iCE40 0x00 subcommand 0x${payload.toString(16)}`,
            });
        }
        break;

      case 0x10:
        currentBank = payload;
        break;

      case 0x20:
        if (crc === 0) {
          crcStatus = crcStatus === "invalid" ? "invalid" : "valid";
        } else {
          crcStatus = "invalid";
          limitations.push(
            `Lattice iCE40 CRC-16-CCITT check at offset ${String(cmdStart)} failed (residual 0x${crc.toString(16).padStart(4, "0")}).`,
          );
        }
        break;

      case 0x50: {
        if (payload === 0) freqrange = "low";
        else if (payload === 1) freqrange = "medium";
        else if (payload === 2) freqrange = "high";
        else {
          return err({
            kind: "malformed",
            message: `byte offset ${String(cmdStart)}: unknown Lattice iCE40 freqrange 0x${payload.toString(16)}`,
          });
        }
        const pushed = pushRegisterWrite("FREQRANGE", payload, freqrange);
        if (!pushed.ok) return pushed;
        break;
      }

      case 0x60:
        currentWidth = payload + 1;
        break;

      case 0x70:
        currentHeight = payload;
        break;

      case 0x80:
        currentOffset = payload;
        break;

      case 0x90: {
        // Bit 5 = warmboot, bit 4 = coldboot, bit 0 = nosleep.
        if ((payload & ~0x31) !== 0) {
          return err({
            kind: "malformed",
            message: `byte offset ${String(cmdStart)}: unknown Lattice iCE40 warmboot/nosleep flags 0x${payload.toString(16)}`,
          });
        }
        warmboot = (payload & 0x20) !== 0 ? "enabled" : "disabled";
        nosleep = (payload & 0x01) !== 0 ? "enabled" : "disabled";
        const pushed = pushRegisterWrite(
          "WARMBOOT_NOSLEEP",
          payload,
          `warmboot=${warmboot} nosleep=${nosleep}`,
        );
        if (!pushed.ok) return pushed;
        break;
      }

      default:
        return err({
          kind: "malformed",
          message: `byte offset ${String(cmdStart)}: unknown Lattice iCE40 command 0x${cmdByte.toString(16)}`,
        });
    }
  }

  // Trailing bytes after Wakeup inside the primary image bound.
  const {
    trailingRawLength,
    trailingStart,
    trailingNonPadSlice,
    trailingPaddingOnly,
  } = inspectTrailingBytes(bytes, pos, primaryEndBound);

  const regions: FpgaDecodedRegion[] = [];
  let cramBanksPopulated = 0;

  for (let bank = 0; bank < ICE40_BANK_COUNT; bank++) {
    const cram = cramBanks[bank];
    if (cram === undefined) continue;
    cramBanksPopulated += 1;
    regions.push({
      path: `frames/cram_bank_${String(bank)}.bin`,
      byteOffset: null,
      declaredSize: cram.data.length,
      encrypted: false,
      limitations: [],
      formatMetadata: {
        kind: "fpga-bitstream-entry",
        role: "fabric-frames",
        vendor: "lattice",
        bram: null,
        has_parity_bits: false,
        parity_sha256: null,
        overwrite_count: 0,
      },
      bytes: cram.data,
    });
  }

  // Unpack non-zero 512-byte EBR blocks only when all 256 rows for that slot were observed.
  let bramRegionsExtracted = 0;
  let hasIncompleteBram = false;
  for (let bank = 0; bank < ICE40_BANK_COUNT; bank++) {
    const bram = bramBanks[bank];
    if (bram === undefined) continue;
    const bankWidthBytes = Math.ceil(bram.widthBits / 8);
    const slotCount = Math.floor(bram.widthBits / ICE40_EBR_WIDTH_BITS);
    let incompleteSlotsInBank = 0;

    for (let slot = 0; slot < slotCount; slot++) {
      const requiredBits = (slot + 1) * ICE40_EBR_WIDTH_BITS;
      let observedSlotRows = 0;
      const limitRows = Math.min(ICE40_EBR_ROWS, bram.height);
      for (let y = 0; y < limitRows; y++) {
        if (bram.rowObservedWidth[y]! >= requiredBits) observedSlotRows += 1;
      }
      if (observedSlotRows < ICE40_EBR_ROWS) {
        if (observedSlotRows > 0) incompleteSlotsInBank += 1;
        continue;
      }
      if (!hasNonZeroIce40EbrSlot(bram.data, bankWidthBytes, bram.height, slot))
        continue;
      const charged = budget.charge(ICE40_EBR_BYTES);
      if (!charged.ok) return charged;
      const unpacked = unpackIce40EbrSlot(
        bram.data,
        bankWidthBytes,
        bram.height,
        slot,
      );
      bramRegionsExtracted += 1;
      const slotStr = String(slot).padStart(2, "0");
      regions.push({
        path: `bram/bank${String(bank)}_ebr${slotStr}.bin`,
        byteOffset: null,
        declaredSize: unpacked.bytes.length,
        encrypted: false,
        limitations: [],
        formatMetadata: {
          kind: "fpga-bitstream-entry",
          role: "bram-region",
          vendor: "lattice",
          bram: {
            primitive: "ice40-ebr",
            bank,
            slot,
            far_base: null,
            half: null,
            row: null,
            column: null,
            tile_index: null,
            y_index: null,
            non_zero_bytes: unpacked.nonZeroBytes,
          },
          has_parity_bits: false,
          parity_sha256: null,
          overwrite_count: 0,
        },
        bytes: unpacked.bytes,
      });
    }

    if (incompleteSlotsInBank > 0 || slotCount === 0) {
      hasIncompleteBram = true;
      let observedRowCount = 0;
      let partialBytes = 0;
      for (let y = 0; y < bram.height; y++) {
        const obsBits = bram.rowObservedWidth[y]!;
        if (obsBits > 0) {
          observedRowCount += 1;
          partialBytes += 4 + Math.ceil(obsBits / 8);
        }
      }
      const partialPath = `frames/bram_bank_${String(bank)}_partial.bin`;
      const partialNotice = `Lattice iCE40 BRAM bank ${String(bank)} has incomplete EBR coverage (${String(observedRowCount)}/${String(ICE40_EBR_ROWS)} row(s) observed across ${String(bram.widthBits)}-bit width); full 512-byte EBR extraction was omitted for incomplete slot(s) so unwritten rows are not filled with zeros (observed rows preserved in ${partialPath}).`;
      limitations.push(partialNotice);
      if (partialBytes > 0) {
        const partialCharge = budget.charge(partialBytes);
        if (!partialCharge.ok) return partialCharge;
        const partialOut = new Uint8Array(partialBytes);
        let cursor = 0;
        for (let y = 0; y < bram.height; y++) {
          const obsBits = bram.rowObservedWidth[y]!;
          if (obsBits === 0) continue;
          const obsRowBytes = Math.ceil(obsBits / 8);
          partialOut[cursor] = (y >>> 8) & 0xff;
          partialOut[cursor + 1] = y & 0xff;
          partialOut[cursor + 2] = (obsRowBytes >>> 8) & 0xff;
          partialOut[cursor + 3] = obsRowBytes & 0xff;
          cursor += 4;
          const srcStart = y * bankWidthBytes;
          partialOut.set(
            bram.data.subarray(srcStart, srcStart + obsRowBytes),
            cursor,
          );
          cursor += obsRowBytes;
        }
        regions.push({
          path: partialPath,
          byteOffset: null,
          declaredSize: partialOut.length,
          encrypted: false,
          limitations: [partialNotice],
          formatMetadata: {
            kind: "fpga-bitstream-entry",
            role: "fabric-frames",
            vendor: "lattice",
            bram: null,
            has_parity_bits: false,
            parity_sha256: null,
            overwrite_count: 0,
          },
          bytes: partialOut,
        });
      }
    }
  }

  // Expose secondary in-file MultiBoot sub-bitstreams cleanly by slot and flash offset.
  for (let i = 0; i < secondarySlotTargets.length; i++) {
    const target = secondarySlotTargets[i]!;
    const end =
      i + 1 < secondarySlotTargets.length
        ? secondarySlotTargets[i + 1]!.offset
        : bytes.length;
    const slice = bytes.subarray(target.offset, end);
    const charged = budget.charge(slice.length);
    if (!charged.ok) return charged;
    const copy = new Uint8Array(slice.length);
    copy.set(slice);
    const addrHex = target.offset.toString(16).padStart(6, "0");
    regions.push({
      path: `multiboot/slot_${String(target.slotIndex)}_0x${addrHex}.bin`,
      byteOffset: target.offset,
      declaredSize: copy.length,
      encrypted: false,
      limitations: [],
      formatMetadata: {
        kind: "fpga-bitstream-entry",
        role: "multiboot-image",
        vendor: "lattice",
        bram: null,
        has_parity_bits: false,
        parity_sha256: null,
        overwrite_count: 0,
      },
      bytes: copy,
    });
  }

  if (!trailingPaddingOnly) {
    const charged = budget.charge(trailingNonPadSlice.length);
    if (!charged.ok) return charged;
    const trailingCopy = new Uint8Array(trailingNonPadSlice.length);
    trailingCopy.set(trailingNonPadSlice);
    limitations.push(
      `${String(trailingNonPadSlice.length)} non-padding trailing byte(s) follow the Lattice iCE40 Wakeup command at offset ${String(trailingStart)} and are exposed as trailing/payload.bin.`,
    );
    regions.push({
      path: "trailing/payload.bin",
      byteOffset: trailingStart,
      declaredSize: trailingCopy.length,
      encrypted: false,
      limitations: [],
      formatMetadata: {
        kind: "fpga-bitstream-entry",
        role: "trailing-payload",
        vendor: "lattice",
        bram: null,
        has_parity_bits: false,
        parity_sha256: null,
        overwrite_count: 0,
      },
      bytes: trailingCopy,
    });
  }

  if (!wakeup) {
    limitations.push(
      "Lattice iCE40 bitstream reached EOF without a Wakeup (0x01 0x06) command.",
    );
  }

  const deviceName = lookupIce40Device(cramWidth, cramHeight);
  if (deviceName === null && cramWidth > 0 && cramHeight > 0) {
    limitations.push(
      `CRAM dimensions ${String(cramWidth)}x${String(cramHeight)} do not match a standard IceStorm iCE40 part (384/1k/8k/5k/u4k/lm4k); device_name remains null.`,
    );
  }

  const commentsWindow = boundedList(comments, FPGA_INLINE_COMMENTS_LIMIT);
  const registerWindow = boundedList(
    registerWrites,
    FPGA_INLINE_REGISTER_WRITES_LIMIT,
  );
  const multibootTargetList = multibootSlots.map((s) => ({
    start_address: s.bootAddress,
    rs_bits: s.slotIndex & 0x3,
    rs_ts_b: s.coldboot,
  }));
  const multibootWindow = boundedList(
    multibootTargetList,
    FPGA_INLINE_MULTIBOOT_TARGETS_LIMIT,
  );

  const security: FpgaBitstreamMetadata["security"] = {
    encrypted: false,
    key_source: "none",
    readback_security: "unknown",
    persist_enabled: null,
    config_fallback_disabled: null,
    icap_select: null,
    cbc_iv_present: false,
    cbc_iv_hex: null,
    ctl0_raw: null,
    ctl1_raw: null,
    cor0_raw: null,
    cor1_raw: null,
    crc_status: crcStatus,
  };

  const boot: FpgaBitstreamMetadata["boot"] = {
    multiboot_targets: [...multibootWindow.items],
    omitted_multiboot_targets: multibootWindow.omitted,
    iprog_triggered: multibootSlots.length > 0,
    warmboot,
    nosleep,
    freqrange,
  };

  const cramGeometry =
    cramWidth > 0 && cramHeight > 0
      ? { width: cramWidth, height: cramHeight }
      : null;
  const bramGeometry =
    bramWidth > 0 && bramHeight > 0
      ? { width: bramWidth, height: bramHeight }
      : null;

  const metadata: FpgaBitstreamMetadata = {
    kind: "fpga-bitstream",
    vendor: "lattice",
    variant: "lattice-ice40-bin",
    family: "ice40",
    device_name: deviceName,
    idcode: null,
    bit_order: "normal",
    sync_offset: syncOffset,
    header: null,
    comments: [...commentsWindow.items],
    omitted_comments: commentsWindow.omitted,
    packet_summary: {
      total_packets: totalCommands,
      type1_packets: 0,
      type2_packets: 0,
      nop_packets: 0,
      register_writes: [...registerWindow.items],
      omitted_register_writes: registerWindow.omitted,
    },
    frames: {
      frame_bytes: null,
      total_frames: cramChunkCount + bramChunkCount,
      clb_frames: cramBanksPopulated,
      bram_frames: bramChunkCount,
      cfg_clb_frames: 0,
      other_frames: 0,
      duplicate_far_overwrites: 0,
      overwritten_fars: [],
      omitted_overwritten_fars: 0,
      cram_geometry: cramGeometry,
      bram_geometry: bramGeometry,
      bram_regions_extracted: bramRegionsExtracted,
    },
    security,
    boot,
    terminated: wakeup,
    trailing_bytes: trailingPaddingOnly
      ? trailingRawLength
      : trailingNonPadSlice.length,
    trailing_padding_only: trailingPaddingOnly,
  };

  const normalizedConfig: FpgaNormalizedConfig = {
    vendor: "lattice",
    family: "ice40",
    device_name: deviceName,
    idcode: null,
    security,
    boot,
    registers: registerWrites,
    cram_geometry: cramGeometry,
    bram_geometry: bramGeometry,
  };

  const complete =
    wakeup &&
    crcStatus !== "invalid" &&
    trailingPaddingOnly &&
    !hasIncompleteBram;

  return ok({
    metadata,
    normalizedConfig,
    regions,
    limitations,
    complete,
  });
};
