import { readUint32At } from "../binaryContainer.js";
import { boundedList } from "../boundedList.js";
import {
  type PoolByteBitset,
  collectXtensaCandidatesSteps,
} from "./firmwareLiteralPoolDecoders.js";
import { filterPoolSlotOverlapsSteps } from "./firmwareLiteralPoolOverlaps.js";
import {
  formatFootprintHex,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
  type FootprintMmioAperture,
} from "./firmwareHardwareFootprint.js";
import type { NonRiscvScanResult } from "./firmwareHardwareFootprintM68k.js";
import type { SubsystemFlags } from "./firmwareHardwareFootprintRiscv.js";
import {
  buildRiscvFootprintCandidates,
  selectActiveRiscvSummary,
  type RiscvDiscoveryBundle,
} from "./firmwareHardwareFootprintRiscvCandidates.js";

export interface StreamDiscovery {
  xtensaSignals: number;
  xtensaConsumedBytes: number;
  espPeripheralSeen: boolean;
  riscv: RiscvDiscoveryBundle;
  riscvConsumedBytesOverride: number | null;
}

export const MAX_SAMPLED_APERTURE_OFFSETS = 16;

export interface ApertureBucket {
  role: FootprintMmioAperture["region_role"];
  count: number;
  readonly offsetCounts: Map<number, number>;
}

export const isEspPeripheralPage = (page: bigint): boolean =>
  (page >= 0x3ff0_0000n && page <= 0x3ff7_f000n) ||
  (page >= 0x6000_0000n && page <= 0x600f_f000n);

const isRiscvVendorMmioPage = (page: bigint): boolean =>
  (page >= 0x0201_0000n && page < 0x0300_0000n) ||
  (page >= 0x1000_0000n && page < 0x1800_0000n) ||
  (page >= 0x4000_0000n && page < 0x4008_0000n) ||
  (page >= 0x5000_0000n && page < 0x5008_0000n);

const classifyRiscvMmioPage = (
  page: bigint,
  isRv32: boolean,
): FootprintMmioAperture["region_role"] | null => {
  if (page >= 0x0200_0000n && page <= 0x0200_f000n) return "riscv_clint";
  if (page >= 0x0c00_0000n && page <= 0x0fff_f000n) return "riscv_plic";
  if (page >= 0x6000_0000n && page <= 0x600f_f000n) {
    return "esp_dport_or_periph";
  }
  if (page === 0xd000_0000n && isRv32) return "rp2040_sio";
  if (page >= 0xe000_0000n && page <= 0xe00f_f000n) return "cortex_m_scs_ppb";
  return isRiscvVendorMmioPage(page) ? "vendor_mmio_peripheral" : null;
};

const classifyNonArmUnknownPage = (
  page: bigint,
): FootprintMmioAperture["region_role"] | null => {
  if (isEspPeripheralPage(page)) return "esp_dport_or_periph";
  if (page >= 0x0200_0000n && page <= 0x0200_f000n) return "riscv_clint";
  if (page >= 0x0c00_0000n && page <= 0x0fff_f000n) return "riscv_plic";
  return (page >= 0x0201_0000n && page < 0x0300_0000n) ||
    (page >= 0x1000_2000n && page < 0x1800_0000n)
    ? "vendor_mmio_peripheral"
    : null;
};

const classifyCortexMOrUnknownMmioPage = (
  page: bigint,
  includeNonArm: boolean,
): FootprintMmioAperture["region_role"] | null => {
  if (page >= 0xe000_0000n && page <= 0xe00f_f000n) return "cortex_m_scs_ppb";
  if (page === 0xd000_0000n) return "rp2040_sio";
  if (page === 0x1000_0000n || page === 0x1000_1000n) return "ficr_uicr_config";
  if (includeNonArm) {
    const nonArm = classifyNonArmUnknownPage(page);
    if (nonArm !== null) return nonArm;
  }
  return page >= 0x4000_0000n && page <= 0x5fff_f000n
    ? "vendor_mmio_peripheral"
    : null;
};

export const classifyMmioPageRole = (
  page: bigint,
  architecture: FootprintArchitecture | null = null,
): FootprintMmioAperture["region_role"] | null => {
  if (architecture === "xtensa") {
    return isEspPeripheralPage(page) ? "esp_dport_or_periph" : null;
  }
  if (architecture === "riscv32" || architecture === "riscv64") {
    return classifyRiscvMmioPage(page, architecture === "riscv32");
  }
  if (architecture === "arm-a32") {
    return page >= 0x4000_0000n && page <= 0x5fff_f000n
      ? "vendor_mmio_peripheral"
      : null;
  }
  return classifyCortexMOrUnknownMmioPage(page, architecture === null);
};

export const applyRetainedMmioFlags = (
  buckets: ReadonlyMap<bigint, ApertureBucket>,
  flags: SubsystemFlags,
  effectiveArch: FootprintArchitecture | null = null,
): void => {
  for (const [page, b] of buckets) {
    if (b.role === "riscv_clint" || b.role === "riscv_plic") {
      flags.timersOrIrqs = true;
    }
    if (
      page === 0xe000_e000n &&
      (effectiveArch === "arm-thumb" || effectiveArch === null)
    ) {
      for (const off of b.offsetCounts.keys()) {
        if (off >= 0xd90 && off <= 0xd9c) flags.mpuOrPmp = true;
        if (off >= 0x010 && off <= 0x5ef) flags.timersOrIrqs = true;
        if (off === 0xd88) flags.fpuSetup = true;
      }
    }
  }
};

export const buildSortedApertures = (
  buckets: ReadonlyMap<bigint, ApertureBucket>,
): FootprintMmioAperture[] => {
  const apertures: FootprintMmioAperture[] = [];
  for (const [page, b] of buckets) {
    const sortedOffsets = [...b.offsetCounts.keys()].sort((x, y) => x - y);
    const sampled = boundedList(sortedOffsets, MAX_SAMPLED_APERTURE_OFFSETS);
    apertures.push({
      page_base_address: formatFootprintHex(page),
      reference_count: b.count,
      distinct_offset_count: sortedOffsets.length,
      omitted_offset_count: sampled.omitted,
      distinct_offsets: sampled.items.map((off) =>
        formatFootprintHex(BigInt(off)),
      ),
      region_role: b.role,
    });
  }
  apertures.sort((a, b) => {
    if (b.reference_count !== a.reference_count) {
      return b.reference_count - a.reference_count;
    }
    const pa = BigInt(a.page_base_address);
    const pb = BigInt(b.page_base_address);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
  return apertures;
};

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

export const createDiscoveryRangePredicate = (
  baseAddressHint: bigint | null,
  candidates: readonly FootprintArchitectureCandidate[],
  artifactSizeBytes: number,
): ((addr: bigint) => boolean) => {
  if (artifactSizeBytes <= 0) return () => false;
  const bases: bigint[] = [];
  if (baseAddressHint !== null) {
    bases.push(baseAddressHint);
  } else {
    for (const c of candidates) {
      if (c.candidate_base_address !== null) {
        bases.push(BigInt(c.candidate_base_address));
      }
    }
  }
  if (bases.length === 0) return () => false;
  const size = BigInt(artifactSizeBytes);
  return (addr: bigint) =>
    bases.some((start) => addr >= start && addr < start + size);
};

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
    score: Math.min(90, 60 + spec.xtensaSignals * 3),
    basis: hint === "xtensa" ? "caller_hint" : "instruction_stream_heuristic",
    supporting_observations: [
      "Observed Xtensa ENTRY/L32R framing alongside Espressif peripheral bus literals",
    ],
  };
};

const capStreamBelowLeadingHeader = (
  cand: FootprintArchitectureCandidate,
  topHeaderScore: number | null,
  architectureHint: FootprintArchitecture | null,
): FootprintArchitectureCandidate =>
  topHeaderScore !== null &&
  architectureHint === null &&
  cand.basis === "instruction_stream_heuristic" &&
  cand.score >= topHeaderScore
    ? { ...cand, score: Math.max(50, topHeaderScore - 5) }
    : cand;

export const appendStreamCandidates = (
  candidates: FootprintArchitectureCandidate[],
  discovery: StreamDiscovery,
  options: {
    readonly architectureHint: FootprintArchitecture | null;
    readonly baseAddressHint: bigint | null;
    readonly scanOffset: number;
  },
): void => {
  let topHeaderScore: number | null = null;
  for (const c of candidates) {
    if (
      c.basis === "vector_header_and_instructions" &&
      (topHeaderScore === null || c.score > topHeaderScore)
    ) {
      topHeaderScore = c.score;
    }
  }
  const rvList = buildRiscvFootprintCandidates(discovery.riscv, options);
  let maxRvScore =
    topHeaderScore !== null && options.architectureHint === null
      ? Math.max(50, topHeaderScore - 5)
      : null;
  for (const rv of rvList) {
    const capped =
      maxRvScore !== null &&
      rv.basis === "instruction_stream_heuristic" &&
      rv.score > maxRvScore
        ? { ...rv, score: maxRvScore }
        : rv;
    candidates.push(capped);
    if (maxRvScore !== null) maxRvScore = Math.max(50, capped.score - 4);
  }
  const xt = buildXtensaFootprintCandidate({
    xtensaSignals: discovery.xtensaSignals,
    hasEspPeripheralEvidence: discovery.espPeripheralSeen,
    architectureHint: options.architectureHint,
    baseAddressHint: options.baseAddressHint,
    scanOffset: options.scanOffset,
  });
  if (xt !== null) {
    candidates.push(
      capStreamBelowLeadingHeader(xt, topHeaderScore, options.architectureHint),
    );
  }
  if (candidates.length === 0 && options.architectureHint !== null) {
    candidates.push({
      architecture: options.architectureHint,
      endianness: options.architectureHint === "m68k" ? "big" : "little",
      candidate_base_address:
        options.baseAddressHint === null
          ? null
          : formatFootprintHex(options.baseAddressHint),
      initial_stack_pointer: null,
      entry_address: null,
      score: 50,
      basis: "caller_hint",
      supporting_observations: [
        "Retained caller-supplied architecture_hint; scanned slice lacked stronger vector header markers",
      ],
    });
  }
  candidates.sort((a, b) => b.score - a.score);
};

export const resolveStreamExaminedBytes = (
  nonRiscvResult: NonRiscvScanResult | null,
  architectureHint: FootprintArchitecture | null,
  discovery: StreamDiscovery,
  finalArch: FootprintArchitecture | null,
): NonRiscvScanResult => {
  const rvConsumed =
    discovery.riscvConsumedBytesOverride ??
    selectActiveRiscvSummary(discovery.riscv, finalArch)?.consumedBytes ??
    0;
  if (finalArch === "riscv32" || finalArch === "riscv64") {
    return {
      examinedBytes: rvConsumed,
      endOffset: rvConsumed,
      unexaminedGap: null,
    };
  }
  if (finalArch === "xtensa") {
    return {
      examinedBytes: discovery.xtensaConsumedBytes,
      endOffset: discovery.xtensaConsumedBytes,
      unexaminedGap: null,
    };
  }
  if (finalArch !== null) {
    return (
      nonRiscvResult ?? { examinedBytes: 0, endOffset: 0, unexaminedGap: null }
    );
  }
  let examined = Math.max(nonRiscvResult?.examinedBytes ?? 0, rvConsumed);
  if (
    (architectureHint === "xtensa" ||
      (discovery.xtensaSignals >= 2 && discovery.espPeripheralSeen)) &&
    discovery.xtensaConsumedBytes > examined
  ) {
    examined = discovery.xtensaConsumedBytes;
  }
  return { examinedBytes: examined, endOffset: examined, unexaminedGap: null };
};
