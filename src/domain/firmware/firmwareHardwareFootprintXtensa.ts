import { readUint32At } from "../binaryContainer.js";
import {
  type PoolByteBitset,
  collectXtensaCandidatesSteps,
} from "./firmwareLiteralPoolDecoders.js";
import { filterPoolSlotOverlapsSteps } from "./firmwareLiteralPoolOverlaps.js";
import {
  formatFootprintHex,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
} from "./firmwareHardwareFootprint.js";
import { FOOTPRINT_CANDIDATE_SCORES } from "./firmwareHardwareFootprintCatalog.js";

export const isEspPeripheralPage = (page: bigint): boolean =>
  (page >= 0x3ff0_0000n && page <= 0x3ff7_f000n) ||
  (page >= 0x6000_0000n && page <= 0x600f_f000n);

const nextMappedAlign4Offset = (baseAddress: number, off: number): number => {
  const rem = ((baseAddress >>> 0) + off) & 3;
  return off + (4 - rem);
};

function* scanXtensaEntriesAndConsumedSteps(
  scanBytes: Buffer,
  baseAddress32: number,
  confirmedPoolBytes: PoolByteBitset,
): Generator<
  "step",
  { readonly entryCount: number; readonly consumedBytes: number },
  void
> {
  let entryCount = 0;
  let off = 0;
  let nextYield = 0x4000;
  const scanEnd = scanBytes.length;
  while (off + 2 <= scanEnd) {
    if (off >= nextYield) {
      yield "step";
      nextYield = off + 0x4000;
    }
    if (confirmedPoolBytes.hasByte(off)) {
      const poolEnd = Math.min(
        scanEnd,
        nextMappedAlign4Offset(baseAddress32, off),
      );
      off = poolEnd > off ? poolEnd : off + 1;
      continue;
    }
    const b0 = scanBytes[off]!;
    const op0 = b0 & 0x0f;
    const width = op0 >= 0x0e ? 1 : op0 >= 0x08 ? 2 : 3;
    if (width > 1 && confirmedPoolBytes.overlaps(off, width)) {
      off += 1;
      continue;
    }
    if (op0 >= 0x0e) {
      off = Math.min(scanEnd, nextMappedAlign4Offset(baseAddress32, off));
      continue;
    }
    if (op0 >= 0x08) {
      off += 2;
      continue;
    }
    if (off + 3 > scanEnd) break;
    const b1 = scanBytes[off + 1]!;
    const b2 = scanBytes[off + 2]!;
    if (b0 === 0 && b1 === 0 && b2 === 0) {
      off = Math.min(scanEnd, nextMappedAlign4Offset(baseAddress32, off));
      continue;
    }
    if (b0 === 0x36 && (b1 & 0x0f) === 0x01) entryCount += 1;
    off += 3;
  }
  return { entryCount, consumedBytes: off };
}

export function* discoverXtensaStreamSteps(
  scanBytes: Buffer,
  baseAddress32: number,
  isInImageRange: (addr: bigint) => boolean,
): Generator<
  "step",
  {
    readonly xtensaSignals: number;
    readonly consumedBytes: number;
    readonly espPeripheralSeen: boolean;
  },
  void
> {
  const raw = yield* collectXtensaCandidatesSteps(
    scanBytes,
    baseAddress32,
    0,
    scanBytes.length,
  );
  const { confirmedPoolBytes } = yield* filterPoolSlotOverlapsSteps(
    raw.candidates,
    scanBytes.length,
  );
  let confirmedLoads = 0;
  let espPeripheralSeen = false;
  for (let i = 0; i < raw.candidates.length; i += 1) {
    if (i > 0 && (i & 0x3fff) === 0) yield "step";
    const insnOff = raw.candidates.insnOffsetAt(i);
    const insnSize = raw.candidates.insnSizeAt(i);
    if (confirmedPoolBytes.overlaps(insnOff, insnSize)) continue;
    confirmedLoads += 1;
    if (espPeripheralSeen) continue;
    const loaded = readUint32At(
      scanBytes,
      raw.candidates.poolOffsetAt(i),
      true,
    );
    if (loaded === undefined) continue;
    const addr = BigInt(loaded >>> 0);
    if (!isInImageRange(addr) && isEspPeripheralPage(addr & ~0xfffn)) {
      espPeripheralSeen = true;
    }
  }
  const { entryCount, consumedBytes } =
    yield* scanXtensaEntriesAndConsumedSteps(
      scanBytes,
      baseAddress32,
      confirmedPoolBytes,
    );
  return {
    xtensaSignals: confirmedLoads + raw.outOfImageTargets + entryCount,
    consumedBytes,
    espPeripheralSeen,
  };
}

export const buildXtensaFootprintCandidate = (spec: {
  readonly xtensaSignals: number;
  readonly hasEspPeripheralEvidence: boolean;
  readonly architectureHint: FootprintArchitecture | null;
  readonly baseAddressHint: bigint | null;
  readonly scanOffset: number;
}): FootprintArchitectureCandidate | null => {
  const hint = spec.architectureHint;
  if (
    !spec.hasEspPeripheralEvidence ||
    spec.xtensaSignals < 2 ||
    (hint !== null && hint !== "xtensa")
  ) {
    return null;
  }
  const entry = spec.scanOffset === 0 ? spec.baseAddressHint : null;
  return {
    architecture: "xtensa",
    endianness: "little",
    candidate_base_address:
      spec.baseAddressHint === null
        ? null
        : formatFootprintHex(spec.baseAddressHint),
    initial_stack_pointer: null,
    entry_address: entry === null ? null : formatFootprintHex(entry),
    score: Math.min(
      FOOTPRINT_CANDIDATE_SCORES.xtensaStreamMax,
      FOOTPRINT_CANDIDATE_SCORES.xtensaStreamBase +
        spec.xtensaSignals * FOOTPRINT_CANDIDATE_SCORES.xtensaPerSignalStep,
    ),
    basis: hint === "xtensa" ? "caller_hint" : "instruction_stream_heuristic",
    supporting_observations: [
      "Observed Xtensa ENTRY/L32R framing alongside Espressif peripheral bus literals",
    ],
  };
};
