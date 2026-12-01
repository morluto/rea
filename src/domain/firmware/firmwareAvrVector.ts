import { readUint16At } from "../binaryContainer.js";
import type { SvdIrqLookupEntry } from "./firmwareSvdInterrupts.js";
import { hex32, type AvrVectorSlot } from "./firmwareVectorTable.js";

/** Maximum byte address of the 22-bit word-addressed AVR program space (8 MiB). */
export const AVR_PROGRAM_SPACE_END_BYTES = 0x80_0000;

const hex16 = (value: number): string =>
  `0x${(value & 0xffff).toString(16).padStart(4, "0")}`;

const signExtend12 = (value: number): number => (value << 20) >> 20;

const isAvrJmpPrefix = (hw: number): boolean => (hw & 0xfe0e) === 0x940c;
const isAvrRjmp = (hw: number): boolean => (hw & 0xf000) === 0xc000;
const isAvrReti = (hw: number): boolean => hw === 0x9518;
const isErasedHalfword = (hw: number): boolean =>
  hw === 0x0000 || hw === 0xffff;

/**
 * Determine whether an AVR vector table uses 2-byte or 4-byte slots from
 * observed instructions within the bounded window, or return `null` when the
 * bytes are compatible with both layouts:
 * - Any 4-byte `JMP` (`1001 010k kkkk 110k`) at a 4-byte-aligned slot (before
 *   any non-erased odd halfword) establishes 4-byte slots, including after
 *   `RJMP; NOP` at `RESET` and zeroed intermediate IRQs.
 * - Any non-erased odd halfword (`offset = 2, 6, 10, ...` not belonging to a
 *   preceding 4-byte `JMP`) establishes 2-byte slots.
 * - Only 2-byte slice (`< 4` bytes) without a `JMP` prefix decodes the single
 *   2-byte `RESET` slot; larger slices containing only `RJMP`/`RETI`/zero/erased
 *   at even 4-byte offsets and `0x0000`/`0xffff` at odd halfwords return `null`.
 */
export const detectAvrSlotBytesWithExtent = (
  tableBytes: Buffer,
  maxEntries = 256,
): { readonly slotBytes: 2 | 4 | null; readonly inspectedBytes: number } => {
  const usableBytes = tableBytes.length & ~1;
  if (usableBytes < 2) return { slotBytes: null, inspectedBytes: 0 };
  const hw0 = readUint16At(tableBytes, 0, true);
  if (isAvrJmpPrefix(hw0)) return { slotBytes: 4, inspectedBytes: 2 };
  if (usableBytes < 4) return { slotBytes: 2, inspectedBytes: 2 };

  const scanLimit = Math.min(usableBytes, maxEntries * 4);
  let furthestByte = 2;
  for (let off = 0; off + 2 <= scanLimit; off += 4) {
    const evenHw = readUint16At(tableBytes, off, true);
    furthestByte = Math.max(furthestByte, off + 2);
    if (isAvrJmpPrefix(evenHw)) {
      return { slotBytes: 4, inspectedBytes: furthestByte };
    }
    if (off + 4 <= scanLimit) {
      const oddHw = readUint16At(tableBytes, off + 2, true);
      furthestByte = Math.max(furthestByte, off + 4);
      if (!isErasedHalfword(oddHw)) {
        return { slotBytes: 2, inspectedBytes: furthestByte };
      }
    }
  }
  return { slotBytes: null, inspectedBytes: furthestByte };
};

export const detectAvrSlotBytes = (
  tableBytes: Buffer,
  maxEntries = 256,
): 2 | 4 | null =>
  detectAvrSlotBytesWithExtent(tableBytes, maxEntries).slotBytes;

const decodeOneAvrRjmpSlot = (options: {
  readonly slotIndex: number;
  readonly fileOffset: number;
  readonly slotAddress: number;
  readonly irqNumber: number | null;
  readonly name: string | null;
  readonly nameBasis: AvrVectorSlot["name_basis"];
  readonly peripheralName: string | null;
  readonly ambiguousNames: string[];
  readonly rawWords: string[];
  readonly hw0: number;
  readonly anomalies: string[];
  readonly activeTargets: { slotIndex: number; address: string }[];
  readonly activeIrqs: number[];
}): AvrVectorSlot => {
  const {
    slotIndex,
    fileOffset,
    slotAddress,
    irqNumber,
    name,
    nameBasis,
    peripheralName,
    ambiguousNames,
    rawWords,
    hw0,
    anomalies,
    activeTargets,
    activeIrqs,
  } = options;
  const wordDisp = signExtend12(hw0 & 0x0fff);
  const byteTarget = slotAddress + 2 + wordDisp * 2;
  if (byteTarget < 0 || byteTarget >= AVR_PROGRAM_SPACE_END_BYTES) {
    const boundReason =
      byteTarget < 0
        ? `uses negative RJMP displacement (${String(wordDisp)} words) wrapping below 0x0`
        : `uses RJMP displacement (${String(wordDisp)} words) exceeding the 8 MiB AVR program address space (${hex32(AVR_PROGRAM_SPACE_END_BYTES)})`;
    anomalies.push(
      `Slot ${String(slotIndex)} (${name ?? `IRQ ${String(irqNumber)}`}) ${boundReason}; flash wrap modulus is unknown, so target_code_address is left null.`,
    );
    return {
      slot_index: slotIndex,
      file_offset: fileOffset,
      slot_address: hex32(slotAddress),
      irq_number: irqNumber,
      name,
      name_basis: nameBasis,
      peripheral_name: peripheralName,
      ambiguous_profile_names: ambiguousNames,
      encoding: "rjmp",
      raw_words: rawWords,
      decoded_mnemonic: `rjmp .${wordDisp >= 0 ? `+${String(wordDisp * 2)}` : String(wordDisp * 2)}`,
      target_code_address: null,
    };
  }
  const targetHex = hex32(byteTarget);
  activeTargets.push({ slotIndex, address: targetHex });
  if (irqNumber !== null) activeIrqs.push(irqNumber);
  return {
    slot_index: slotIndex,
    file_offset: fileOffset,
    slot_address: hex32(slotAddress),
    irq_number: irqNumber,
    name,
    name_basis: nameBasis,
    peripheral_name: peripheralName,
    ambiguous_profile_names: ambiguousNames,
    encoding: "rjmp",
    raw_words: rawWords,
    decoded_mnemonic: `rjmp ${targetHex}`,
    target_code_address: targetHex,
  };
};

export interface DecodedAvrVectorSlots {
  readonly slotBytes: 2 | 4 | null;
  readonly addressableEntries: number;
  readonly widthAmbiguous: boolean;
  readonly slots: AvrVectorSlot[];
  readonly activeTargets: readonly {
    readonly slotIndex: number;
    readonly address: string;
  }[];
  readonly activeIrqs: readonly number[];
  readonly decodedSlotBytes: number;
  readonly consumedBytes: number;
}

export const decodeAvrVectorSlots = (options: {
  readonly tableBytes: Buffer;
  readonly vectorTableOffset: number;
  readonly baseAddress: number;
  readonly maxEntries: number;
  readonly explicitSlotBytes?: 2 | 4;
  readonly svdMap: ReadonlyMap<number, SvdIrqLookupEntry>;
  readonly anomalies: string[];
}): DecodedAvrVectorSlots => {
  const {
    tableBytes,
    vectorTableOffset,
    baseAddress,
    maxEntries,
    explicitSlotBytes,
    svdMap,
    anomalies,
  } = options;
  const tableAddress = baseAddress + vectorTableOffset;
  const detection =
    explicitSlotBytes !== undefined
      ? { slotBytes: explicitSlotBytes, inspectedBytes: 0 }
      : detectAvrSlotBytesWithExtent(tableBytes, maxEntries);
  const slotBytes = detection.slotBytes;

  const slots: AvrVectorSlot[] = [];
  const activeTargets: { slotIndex: number; address: string }[] = [];
  const activeIrqs: number[] = [];

  if (slotBytes === null) {
    // Width is ambiguous between 2-byte and 4-byte AVR slots: decode RESET (slot 0)
    // only so subsequent IRQ indices and SVD names are never misassigned.
    if (
      tableBytes.length >= 2 &&
      maxEntries >= 1 &&
      tableAddress < AVR_PROGRAM_SPACE_END_BYTES
    ) {
      const hw0 = readUint16At(tableBytes, 0, true);
      const rawWords = [hex16(hw0)];
      if (isErasedHalfword(hw0)) {
        slots.push({
          slot_index: 0,
          file_offset: vectorTableOffset,
          slot_address: hex32(tableAddress),
          irq_number: null,
          name: "RESET",
          name_basis: "architecture_manual",
          peripheral_name: null,
          ambiguous_profile_names: [],
          encoding: "zero_or_erased",
          raw_words: rawWords,
          decoded_mnemonic: null,
          target_code_address: null,
        });
      } else if (isAvrRjmp(hw0)) {
        slots.push(
          decodeOneAvrRjmpSlot({
            slotIndex: 0,
            fileOffset: vectorTableOffset,
            slotAddress: tableAddress,
            irqNumber: null,
            name: "RESET",
            nameBasis: "architecture_manual",
            peripheralName: null,
            ambiguousNames: [],
            rawWords,
            hw0,
            anomalies,
            activeTargets,
            activeIrqs,
          }),
        );
      } else if (isAvrReti(hw0)) {
        slots.push({
          slot_index: 0,
          file_offset: vectorTableOffset,
          slot_address: hex32(tableAddress),
          irq_number: null,
          name: "RESET",
          name_basis: "architecture_manual",
          peripheral_name: null,
          ambiguous_profile_names: [],
          encoding: "reti",
          raw_words: rawWords,
          decoded_mnemonic: "reti",
          target_code_address: null,
        });
      } else {
        slots.push({
          slot_index: 0,
          file_offset: vectorTableOffset,
          slot_address: hex32(tableAddress),
          irq_number: null,
          name: "RESET",
          name_basis: "architecture_manual",
          peripheral_name: null,
          ambiguous_profile_names: [],
          encoding: "unrecognized",
          raw_words: rawWords,
          decoded_mnemonic: null,
          target_code_address: null,
        });
      }
    }
    anomalies.push(
      "AVR vector slot width (2 vs 4 bytes) is ambiguous because observed bytes contain neither a 32-bit JMP nor a non-erased odd halfword; pass avr_slot_bytes (2 or 4) to decode interrupt vectors past RESET.",
    );
    const decodedSlotBytes = slots.length * 2;
    return {
      slotBytes: null,
      addressableEntries: slots.length,
      widthAmbiguous: true,
      slots,
      activeTargets,
      activeIrqs,
      decodedSlotBytes,
      consumedBytes: Math.max(decodedSlotBytes, detection.inspectedBytes),
    };
  }

  const addressableEntries =
    tableAddress >= AVR_PROGRAM_SPACE_END_BYTES
      ? 0
      : Math.floor((AVR_PROGRAM_SPACE_END_BYTES - tableAddress) / slotBytes);
  const entryCount = Math.min(
    maxEntries,
    Math.floor(tableBytes.length / slotBytes),
    addressableEntries,
  );

  for (let i = 0; i < entryCount; i += 1) {
    const rel = i * slotBytes;
    const slotAddress = tableAddress + rel;
    const hw0 = readUint16At(tableBytes, rel, true);
    const hw1 =
      slotBytes === 4 ? readUint16At(tableBytes, rel + 2, true) : undefined;
    const rawWords =
      hw1 === undefined ? [hex16(hw0)] : [hex16(hw0), hex16(hw1)];

    const irqNumber = i === 0 ? null : i - 1;
    let name: string | null = i === 0 ? "RESET" : null;
    let nameBasis: AvrVectorSlot["name_basis"] =
      i === 0 ? "architecture_manual" : "observed_slot";
    let peripheralName: string | null = null;
    let ambiguousNames: string[] = [];
    if (irqNumber !== null) {
      const svd = svdMap.get(irqNumber);
      if (svd !== undefined) {
        if (svd.primaryName !== null) {
          name = svd.primaryName;
          nameBasis = "explicit_profile";
          peripheralName = svd.primaryPeripheral;
        } else {
          ambiguousNames = [...svd.ambiguousNames];
        }
      }
    }

    const isErased =
      isErasedHalfword(hw0) && (hw1 === undefined || isErasedHalfword(hw1));
    if (isErased) {
      slots.push({
        slot_index: i,
        file_offset: vectorTableOffset + rel,
        slot_address: hex32(slotAddress),
        irq_number: irqNumber,
        name,
        name_basis: nameBasis,
        peripheral_name: peripheralName,
        ambiguous_profile_names: ambiguousNames,
        encoding: "zero_or_erased",
        raw_words: rawWords,
        decoded_mnemonic: null,
        target_code_address: null,
      });
      continue;
    }

    if (slotBytes === 4 && hw1 !== undefined && isAvrJmpPrefix(hw0)) {
      const wordTarget = (((hw0 >>> 4) & 0x1f) << 17) | ((hw0 & 1) << 16) | hw1;
      const byteTarget = wordTarget * 2;
      const targetHex = hex32(byteTarget);
      activeTargets.push({ slotIndex: i, address: targetHex });
      if (irqNumber !== null) activeIrqs.push(irqNumber);
      slots.push({
        slot_index: i,
        file_offset: vectorTableOffset + rel,
        slot_address: hex32(slotAddress),
        irq_number: irqNumber,
        name,
        name_basis: nameBasis,
        peripheral_name: peripheralName,
        ambiguous_profile_names: ambiguousNames,
        encoding: "jmp",
        raw_words: rawWords,
        decoded_mnemonic: `jmp ${targetHex}`,
        target_code_address: targetHex,
      });
      continue;
    }

    if (isAvrRjmp(hw0) && (hw1 === undefined || isErasedHalfword(hw1))) {
      slots.push(
        decodeOneAvrRjmpSlot({
          slotIndex: i,
          fileOffset: vectorTableOffset + rel,
          slotAddress,
          irqNumber,
          name,
          nameBasis,
          peripheralName,
          ambiguousNames,
          rawWords,
          hw0,
          anomalies,
          activeTargets,
          activeIrqs,
        }),
      );
      continue;
    }

    if (isAvrReti(hw0) && (hw1 === undefined || isErasedHalfword(hw1))) {
      slots.push({
        slot_index: i,
        file_offset: vectorTableOffset + rel,
        slot_address: hex32(slotAddress),
        irq_number: irqNumber,
        name,
        name_basis: nameBasis,
        peripheral_name: peripheralName,
        ambiguous_profile_names: ambiguousNames,
        encoding: "reti",
        raw_words: rawWords,
        decoded_mnemonic: "reti",
        target_code_address: null,
      });
      continue;
    }

    slots.push({
      slot_index: i,
      file_offset: vectorTableOffset + rel,
      slot_address: hex32(slotAddress),
      irq_number: irqNumber,
      name,
      name_basis: nameBasis,
      peripheral_name: peripheralName,
      ambiguous_profile_names: ambiguousNames,
      encoding: "unrecognized",
      raw_words: rawWords,
      decoded_mnemonic: null,
      target_code_address: null,
    });
  }

  const decodedSlotBytes = entryCount * slotBytes;
  return {
    slotBytes,
    addressableEntries,
    widthAmbiguous: false,
    slots,
    activeTargets,
    activeIrqs,
    decodedSlotBytes,
    consumedBytes: Math.max(decodedSlotBytes, detection.inspectedBytes),
  };
};
