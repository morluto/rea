import { readUint32At } from "../binaryContainer.js";
import { boundedList } from "../boundedList.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
  MAX_FOOTPRINT_APERTURES,
  formatFootprintHex,
  type FirmwareHardwareFootprintReport,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
  type FootprintMmioAperture,
} from "./firmwareHardwareFootprint.js";
import {
  buildRecommendedProbes,
  classifyMmioPageRole,
  matchSocApertureRules,
  probeLeadingVectorHeaders,
} from "./firmwareHardwareFootprintCatalog.js";
import {
  walkRiscvInstructionStream,
  type RiscvFootprintState,
} from "./firmwareHardwareFootprintRiscv.js";

const MAX_SAMPLED_APERTURE_OFFSETS = 16;

export interface ParseFirmwareHardwareFootprintOptions {
  readonly artifactPath: string;
  readonly artifactSha256: string;
  readonly artifactSizeBytes: number;
  readonly architectureHint: FootprintArchitecture | null;
  readonly baseAddressHint: bigint | null;
  readonly scanOffset: number;
  readonly scanBytes: Buffer;
  readonly truncatedByScanBudget: boolean;
  readonly maxApertures: number;
  readonly maxRepresentationBytes: number;
}

interface SubsystemFlags {
  vectorTable: boolean;
  timersOrIrqs: boolean;
  mpuOrPmp: boolean;
  watchdog: boolean;
  fpuSetup: boolean;
}

interface ApertureBucket {
  readonly role: FootprintMmioAperture["region_role"];
  count: number;
  readonly offsets: Set<number>;
}

const probeVectorHeaderCandidates = (
  options: ParseFirmwareHardwareFootprintOptions,
  flags: SubsystemFlags,
): FootprintArchitectureCandidate[] => {
  const found = probeLeadingVectorHeaders(options);
  if (found.length > 0) flags.vectorTable = true;
  return found;
};

const updateFlagsFromMmio = (
  u32: bigint,
  page: bigint,
  role: FootprintMmioAperture["region_role"],
  flags: SubsystemFlags,
): void => {
  if (u32 >= 0xe000_ed90n && u32 <= 0xe000_ed9cn) flags.mpuOrPmp = true;
  if (
    (u32 >= 0xe000_e010n && u32 <= 0xe000_e5efn) ||
    role === "riscv_clint" ||
    role === "riscv_plic"
  ) {
    flags.timersOrIrqs = true;
  }
  if (u32 === 0xe000_ed88n) flags.fpuSetup = true;
  if (page === 0x4000_3000n) flags.watchdog = true;
};

interface StreamScanState {
  readonly buckets: Map<bigint, ApertureBucket>;
  readonly overflowPages: Set<bigint>;
  overflowExceededMaxBudget: boolean;
  readonly flags: SubsystemFlags;
  readonly maxApertures: number;
  xtensaSignals: number;
  riscvSignals: number;
  riscvDerivedBase: bigint | null;
  riscvEntrySp: bigint | null;
}

const recordMmioAddress = (state: StreamScanState, addr: bigint): void => {
  const u32 = addr & 0xffff_ffffn;
  const page = u32 & ~0xfffn;
  const role = classifyMmioPageRole(page);
  if (role === null) return;
  updateFlagsFromMmio(u32, page, role, state.flags);

  let bucket = state.buckets.get(page);
  if (bucket === undefined) {
    if (state.buckets.size >= state.maxApertures) {
      if (!state.overflowPages.has(page)) {
        if (
          state.buckets.size + state.overflowPages.size <=
          MAX_FOOTPRINT_APERTURES
        ) {
          state.overflowPages.add(page);
        } else {
          state.overflowExceededMaxBudget = true;
        }
      }
      return;
    }
    bucket = { role, count: 0, offsets: new Set() };
    state.buckets.set(page, bucket);
  }
  bucket.count += 1;
  bucket.offsets.add(Number(u32 - page));
};

const scanAlignedLiteralAndXtensaWord = (
  state: StreamScanState,
  word: number,
): void => {
  const uWord = BigInt(word >>> 0);
  if (classifyMmioPageRole(uWord & ~0xfffn) !== null) {
    recordMmioAddress(state, uWord);
  }
  if (
    ((word & 0xffff) === 0x5555 ||
      (word & 0xffff) === 0xcccc ||
      word >>> 16 === 0x5555) &&
    state.buckets.has(0x4000_3000n)
  ) {
    state.flags.watchdog = true;
  }
  if (
    ((word & 0xff) === 0x36 || (word & 0xf) === 0x1) &&
    (state.buckets.has(0x3ff0_0000n) ||
      state.buckets.has(0x3ff4_0000n) ||
      state.buckets.has(0x6000_0000n))
  ) {
    state.xtensaSignals += 1;
  }
};

const nullableHex = (val: bigint | null): string | null =>
  val === null ? null : formatFootprintHex(val);

const buildRiscvCandidate = (
  state: StreamScanState,
  options: ParseFirmwareHardwareFootprintOptions,
): FootprintArchitectureCandidate | null => {
  const hint = options.architectureHint;
  if (
    state.riscvSignals < 3 ||
    (hint !== null && hint !== "riscv32" && hint !== "riscv64")
  ) {
    return null;
  }
  const arch: FootprintArchitecture =
    hint === "riscv64" ? "riscv64" : "riscv32";
  const base = options.baseAddressHint ?? state.riscvDerivedBase;
  const entry = options.scanOffset === 0 ? options.baseAddressHint : null;
  return {
    architecture: arch,
    endianness: "little",
    candidate_base_address: nullableHex(base),
    initial_stack_pointer: nullableHex(state.riscvEntrySp),
    entry_address: nullableHex(entry),
    score: Math.min(95, 65 + state.riscvSignals * 4),
    basis: hint === arch ? "caller_hint" : "instruction_stream_heuristic",
    supporting_observations: [
      `Observed ${String(state.riscvSignals)} RISC-V LUI+load/store and machine-mode CSR (mtvec/mstatus/mie/pmp) idioms`,
    ],
  };
};

const buildXtensaCandidate = (
  state: StreamScanState,
  options: ParseFirmwareHardwareFootprintOptions,
): FootprintArchitectureCandidate | null => {
  const hint = options.architectureHint;
  if (state.xtensaSignals < 2 || (hint !== null && hint !== "xtensa")) {
    return null;
  }
  const entry = options.scanOffset === 0 ? options.baseAddressHint : null;
  return {
    architecture: "xtensa",
    endianness: "little",
    candidate_base_address: nullableHex(options.baseAddressHint),
    initial_stack_pointer: null,
    entry_address: nullableHex(entry),
    score: Math.min(90, 60 + state.xtensaSignals * 3),
    basis: hint === "xtensa" ? "caller_hint" : "instruction_stream_heuristic",
    supporting_observations: [
      "Observed Xtensa ENTRY/L32R framing alongside Espressif peripheral bus literals",
    ],
  };
};

const appendStreamCandidates = (
  candidates: FootprintArchitectureCandidate[],
  state: StreamScanState,
  options: ParseFirmwareHardwareFootprintOptions,
): void => {
  const rv = buildRiscvCandidate(state, options);
  if (rv !== null) candidates.push(rv);
  const xt = buildXtensaCandidate(state, options);
  if (xt !== null) candidates.push(xt);
  if (candidates.length === 0 && options.architectureHint !== null) {
    candidates.push({
      architecture: options.architectureHint,
      endianness: options.architectureHint === "m68k" ? "big" : "little",
      candidate_base_address: nullableHex(options.baseAddressHint),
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

const buildSortedApertures = (
  buckets: ReadonlyMap<bigint, ApertureBucket>,
): FootprintMmioAperture[] => {
  const apertures: FootprintMmioAperture[] = [];
  for (const [page, b] of buckets) {
    const sortedOffsets = [...b.offsets].sort((x, y) => x - y);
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

const assembleFootprintReport = (
  options: ParseFirmwareHardwareFootprintOptions,
  candidates: readonly FootprintArchitectureCandidate[],
  apertures: readonly FootprintMmioAperture[],
  state: StreamScanState,
): Result<FirmwareHardwareFootprintReport, ParseFailureError<"limit">> => {
  const topCandidate = candidates[0] ?? null;
  const socMatches = matchSocApertureRules(
    topCandidate,
    new Set(state.buckets.keys()),
  );
  const probes = buildRecommendedProbes({
    artifactPath: options.artifactPath,
    scanOffset: options.scanOffset,
    topCandidate,
    hasVectorTable: state.flags.vectorTable,
    fpuSetup: state.flags.fpuSetup,
  });
  const coverageAcc = new CoverageAccumulator().recordComplete();
  const limitations: string[] = [
    "Hardware footprint triage derives candidate base addresses and SoC family matches from static vector headers and MMIO address-aperture signatures; exact part numbers and pinout variants require an explicit CMSIS-SVD or Devicetree profile.",
  ];
  const availableFromOffset = Math.max(
    0,
    options.artifactSizeBytes - options.scanOffset,
  );
  if (options.truncatedByScanBudget) {
    const msg = `Scanned ${String(options.scanBytes.length)} of ${String(availableFromOffset)} available byte(s) from offset ${String(options.scanOffset)} due to max_scan_bytes.`;
    coverageAcc.recordOmission(msg);
    limitations.push(msg);
  }
  const omittedOffsetTotal = apertures.reduce(
    (sum, a) => sum + a.omitted_offset_count,
    0,
  );
  if (omittedOffsetTotal > 0) {
    const omittedPageCount = apertures.filter(
      (a) => a.omitted_offset_count > 0,
    ).length;
    limitations.push(
      `Sampled the first ${String(MAX_SAMPLED_APERTURE_OFFSETS)} distinct_offsets in ${String(omittedPageCount)} MMIO aperture(s); ${String(omittedOffsetTotal)} additional distinct offset(s) are counted in omitted_offset_count.`,
    );
  }

  const report: FirmwareHardwareFootprintReport = {
    artifact: {
      path: options.artifactPath,
      sha256: options.artifactSha256,
      size_bytes: options.artifactSizeBytes,
    },
    scan_range: {
      start: options.scanOffset,
      end: options.scanOffset + options.scanBytes.length,
    },
    coverage: {
      status: coverageAcc.finalizeKnown(),
      examined_bytes: options.scanBytes.length,
      available_from_offset_bytes: availableFromOffset,
    },
    architecture_candidates: [...candidates],
    mmio_apertures: [...apertures],
    soc_family_matches: socMatches,
    active_subsystems: {
      vector_table: state.flags.vectorTable,
      mmio_peripherals: apertures.length > 0,
      system_timers_or_irqs: state.flags.timersOrIrqs,
      memory_protection_mpu_pmp: state.flags.mpuOrPmp,
      hardware_watchdog: state.flags.watchdog,
      fpu_coprocessor_setup: state.flags.fpuSetup,
    },
    recommended_probes: probes,
    counts: {
      architecture_candidate_count: candidates.length,
      mmio_aperture_count: apertures.length,
      soc_family_match_count: socMatches.length,
      recommended_probe_count: probes.length,
    },
    limitations,
  };

  const repBytes = Buffer.byteLength(JSON.stringify(report), "utf8");
  if (repBytes > options.maxRepresentationBytes) {
    return err(
      decodeLimit(
        FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
        `Hardware footprint report requires ${String(repBytes)} UTF-8 bytes, exceeding max_representation_bytes (${String(options.maxRepresentationBytes)}).`,
        {
          name: "max_representation_bytes",
          maximum: options.maxRepresentationBytes,
          required: repBytes,
        },
      ),
    );
  }
  return ok(report);
};

const runOptionalRiscvStream = function* (
  options: ParseFirmwareHardwareFootprintOptions,
  state: StreamScanState,
): Generator<"step", void, void> {
  const hint = options.architectureHint;
  if (hint !== null && hint !== "riscv32" && hint !== "riscv64") return;
  const rvState: RiscvFootprintState = {
    rvLuiRegs: new Map(),
    riscvSignals: 0,
    riscvDerivedBase: null,
    riscvEntrySp: null,
    vectorTable: state.flags.vectorTable,
    timersOrIrqs: state.flags.timersOrIrqs,
    mpuOrPmp: state.flags.mpuOrPmp,
    fpuSetup: state.flags.fpuSetup,
    onMmioAddress: (addr) => recordMmioAddress(state, addr),
  };
  yield* walkRiscvInstructionStream(
    options.scanBytes,
    rvState,
    hint === "riscv64",
  );
  state.riscvSignals = rvState.riscvSignals;
  state.riscvDerivedBase = rvState.riscvDerivedBase;
  state.riscvEntrySp = rvState.riscvEntrySp;
  state.flags.vectorTable = rvState.vectorTable;
  state.flags.timersOrIrqs = rvState.timersOrIrqs;
  state.flags.mpuOrPmp = rvState.mpuOrPmp;
  state.flags.fpuSetup = rvState.fpuSetup;
};

export function* inspectFirmwareHardwareFootprintSteps(
  options: ParseFirmwareHardwareFootprintOptions,
): Generator<
  "step",
  Result<FirmwareHardwareFootprintReport, ParseFailureError<"limit">>,
  void
> {
  const flags: SubsystemFlags = {
    vectorTable: false,
    timersOrIrqs: false,
    mpuOrPmp: false,
    watchdog: false,
    fpuSetup: false,
  };
  const candidates = probeVectorHeaderCandidates(options, flags);
  yield "step";

  const state: StreamScanState = {
    buckets: new Map(),
    overflowPages: new Set(),
    overflowExceededMaxBudget: false,
    flags,
    maxApertures: options.maxApertures,
    xtensaSignals: 0,
    riscvSignals: 0,
    riscvDerivedBase: null,
    riscvEntrySp: null,
  };

  for (let off = 0; off + 4 <= options.scanBytes.length; off += 4) {
    if (off > 0 && (off & 0x3fff) === 0) yield "step";
    scanAlignedLiteralAndXtensaWord(
      state,
      readUint32At(options.scanBytes, off, true),
    );
  }
  yield* runOptionalRiscvStream(options, state);

  if (state.overflowPages.size > 0 || state.overflowExceededMaxBudget) {
    const totalDistinct = state.buckets.size + state.overflowPages.size;
    return err(
      decodeLimit(
        FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
        state.overflowExceededMaxBudget
          ? `Observed more than ${String(MAX_FOOTPRINT_APERTURES)} distinct 4 KiB MMIO apertures, exceeding max_apertures (${String(options.maxApertures)}).`
          : `Observed ${String(totalDistinct)} distinct 4 KiB MMIO apertures, exceeding max_apertures (${String(options.maxApertures)}).`,
        {
          name: "max_apertures",
          maximum: options.maxApertures,
          required: state.overflowExceededMaxBudget
            ? MAX_FOOTPRINT_APERTURES + 1
            : totalDistinct,
        },
      ),
    );
  }

  appendStreamCandidates(candidates, state, options);
  const apertures = buildSortedApertures(state.buckets);
  return assembleFootprintReport(options, candidates, apertures, state);
}

export const inspectFirmwareHardwareFootprint = (
  options: ParseFirmwareHardwareFootprintOptions,
): Result<FirmwareHardwareFootprintReport, ParseFailureError<"limit">> => {
  const gen = inspectFirmwareHardwareFootprintSteps(options);
  while (true) {
    const step = gen.next();
    if (step.done) return step.value;
  }
};
