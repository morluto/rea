import { boundedList } from "../boundedList.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import {
  FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
  MAX_FOOTPRINT_APERTURES,
  formatFootprintHex,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
  type FootprintMmioAperture,
  type SubsystemFlags,
} from "./firmwareHardwareFootprint.js";
import { FOOTPRINT_CANDIDATE_SCORES } from "./firmwareHardwareFootprintCatalog.js";
import type { NonRiscvScanResult } from "./firmwareHardwareFootprintM68k.js";
import {
  buildRiscvFootprintCandidates,
  selectActiveRiscvSummary,
  type RiscvDiscoveryBundle,
} from "./firmwareHardwareFootprintRiscvCandidates.js";
import {
  buildXtensaFootprintCandidate,
  isEspPeripheralPage,
} from "./firmwareHardwareFootprintXtensa.js";

/*
 * Architecture-neutral scan orchestration: MMIO page roles, aperture
 * aggregation, candidate ranking and examined-byte coverage. Each
 * per-ISA module only decodes its own instruction stream.
 */

export interface AddressRange {
  readonly start: bigint;
  readonly end: bigint;
}

export interface StreamDiscovery {
  xtensaSignals: number;
  xtensaConsumedBytes: number;
  espPeripheralSeen: boolean;
  riscv: RiscvDiscoveryBundle;
  riscvConsumedBytesOverride: number | null;
}

export const MAX_SAMPLED_APERTURE_OFFSETS = 16;

interface ApertureBucket {
  role: FootprintMmioAperture["region_role"];
  count: number;
  readonly offsetCounts: Map<number, number>;
}

/** Owns distinct 4 KiB MMIO aperture buckets and bounded overflow accounting. */
export class ApertureCollection {
  readonly buckets = new Map<bigint, ApertureBucket>();
  private readonly overflowPages = new Set<bigint>();
  private overflowExceededMaxBudget = false;
  readonly maxApertures: number;

  constructor(maxApertures: number) {
    this.maxApertures = maxApertures;
  }

  get hasOverflow(): boolean {
    return this.overflowPages.size > 0 || this.overflowExceededMaxBudget;
  }

  get refusalCertain(): boolean {
    return this.overflowExceededMaxBudget;
  }

  record(
    addr: bigint,
    imageRange: AddressRange | null,
    arch: FootprintArchitecture | null,
  ): boolean {
    if (addr < 0n || addr > 0xffff_ffffn) return false;
    if (
      imageRange !== null &&
      addr >= imageRange.start &&
      addr < imageRange.end
    ) {
      return false;
    }
    const page = addr & ~0xfffn;
    const role = classifyMmioPageRole(page, arch);
    if (role === null) return false;

    let bucket = this.buckets.get(page);
    if (bucket === undefined) {
      if (this.buckets.size >= this.maxApertures) {
        this.recordOverflowPage(page);
        return false;
      }
      bucket = { role, count: 0, offsetCounts: new Map() };
      this.buckets.set(page, bucket);
    }
    bucket.count += 1;
    const pageOff = Number(addr - page);
    bucket.offsetCounts.set(
      pageOff,
      (bucket.offsetCounts.get(pageOff) ?? 0) + 1,
    );
    return true;
  }

  toLimitError(): ParseFailureError<"limit"> {
    const totalDistinct = this.buckets.size + this.overflowPages.size;
    return decodeLimit(
      FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
      this.overflowExceededMaxBudget
        ? `Observed more than ${String(MAX_FOOTPRINT_APERTURES)} distinct 4 KiB MMIO apertures, exceeding max_apertures (${String(this.maxApertures)}).`
        : `Observed ${String(totalDistinct)} distinct 4 KiB MMIO apertures, exceeding max_apertures (${String(this.maxApertures)}).`,
      {
        name: "max_apertures",
        maximum: this.maxApertures,
        required: this.overflowExceededMaxBudget
          ? MAX_FOOTPRINT_APERTURES + 1
          : totalDistinct,
      },
    );
  }

  toSortedApertures(): FootprintMmioAperture[] {
    return buildSortedApertures(this.buckets);
  }

  private recordOverflowPage(page: bigint): void {
    if (this.overflowPages.has(page)) return;
    if (
      this.buckets.size + this.overflowPages.size <=
      MAX_FOOTPRINT_APERTURES
    ) {
      this.overflowPages.add(page);
    } else {
      this.overflowExceededMaxBudget = true;
    }
  }
}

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

const classifyMmioPageRole = (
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

const buildSortedApertures = (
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

const capStreamBelowLeadingHeader = (
  cand: FootprintArchitectureCandidate,
  topHeaderScore: number | null,
  architectureHint: FootprintArchitecture | null,
): FootprintArchitectureCandidate =>
  topHeaderScore !== null &&
  architectureHint === null &&
  cand.basis === "instruction_stream_heuristic" &&
  cand.score >= topHeaderScore
    ? {
        ...cand,
        score: Math.max(
          FOOTPRINT_CANDIDATE_SCORES.callerHintFloor,
          topHeaderScore - FOOTPRINT_CANDIDATE_SCORES.streamHeaderMargin,
        ),
      }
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
      ? Math.max(
          FOOTPRINT_CANDIDATE_SCORES.callerHintFloor,
          topHeaderScore - FOOTPRINT_CANDIDATE_SCORES.streamHeaderMargin,
        )
      : null;
  for (const rv of rvList) {
    const capped =
      maxRvScore !== null &&
      rv.basis === "instruction_stream_heuristic" &&
      rv.score > maxRvScore
        ? { ...rv, score: maxRvScore }
        : rv;
    candidates.push(capped);
    if (maxRvScore !== null) {
      maxRvScore = Math.max(
        FOOTPRINT_CANDIDATE_SCORES.callerHintFloor,
        capped.score - FOOTPRINT_CANDIDATE_SCORES.streamSecondaryStep,
      );
    }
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
      score: FOOTPRINT_CANDIDATE_SCORES.callerHintFloor,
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
