import { readUint32At } from "../binaryContainer.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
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

const signExtend32 = (val: number, bits: number): bigint => {
  const shift = 32 - bits;
  return BigInt((val << shift) >> shift);
};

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
  readonly offsets: Set<string>;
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
  readonly rvLuiRegs: Map<number, bigint>;
  readonly flags: SubsystemFlags;
  readonly maxApertures: number;
  apertureOverflowRequired: number | null;
  riscvSignals: number;
  xtensaSignals: number;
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
      state.apertureOverflowRequired =
        (state.apertureOverflowRequired ?? state.buckets.size) + 1;
      return;
    }
    bucket = { role, count: 0, offsets: new Set() };
    state.buckets.set(page, bucket);
  }
  bucket.count += 1;
  if (bucket.offsets.size < 16) {
    bucket.offsets.add(formatFootprintHex(u32 - page));
  }
};

const inspectRiscvCsr = (
  state: StreamScanState,
  csr: number,
  rs1: number,
): void => {
  const isPmp = csr >= 0x3a0 && csr <= 0x3ef;
  const isCoreCsr =
    csr === 0x300 ||
    csr === 0x304 ||
    csr === 0x305 ||
    csr === 0x341 ||
    csr === 0x342;
  if (!isCoreCsr && !isPmp) return;
  state.riscvSignals += 3;
  if (csr === 0x305) state.flags.vectorTable = true;
  if (csr === 0x304) state.flags.timersOrIrqs = true;
  if (csr === 0x300) state.flags.fpuSetup = true;
  if (isPmp) state.flags.mpuOrPmp = true;
  const baseVal = state.rvLuiRegs.get(rs1);
  if (
    csr === 0x305 &&
    baseVal !== undefined &&
    state.riscvDerivedBase === null
  ) {
    state.riscvDerivedBase = baseVal & 0xfff0_0000n;
  }
};

const inspectRiscvWord = (state: StreamScanState, word: number): void => {
  const opcode = word & 0x7f;
  const rd = (word >>> 7) & 0x1f;
  const funct3 = (word >>> 12) & 0x7;
  const rs1 = (word >>> 15) & 0x1f;
  if (opcode === 0x37) {
    const upper = BigInt((word & 0xffff_f000) >>> 0);
    if (rd !== 0) state.rvLuiRegs.set(rd, upper);
    if (rd === 2 && upper >= 0x2000_0000n && upper <= 0x9000_0000n) {
      state.riscvSignals += 2;
      state.riscvEntrySp ??= upper;
    }
    return;
  }
  const baseVal = state.rvLuiRegs.get(rs1);
  if (
    (opcode === 0x13 || opcode === 0x03 || opcode === 0x23) &&
    baseVal !== undefined
  ) {
    const delta =
      opcode === 0x23
        ? signExtend32(((word >>> 25) << 5) | rd, 12)
        : signExtend32(word >>> 20, 12);
    const eff = (baseVal + delta) & 0xffff_ffffn;
    recordMmioAddress(state, eff);
    if (opcode !== 0x13) state.riscvSignals += 1;
    else if (rd === 2 && rs1 === 2 && state.riscvEntrySp !== null) {
      state.riscvEntrySp = eff;
    }
    return;
  }
  if (opcode === 0x73 && funct3 >= 1 && funct3 <= 6) {
    inspectRiscvCsr(state, (word >>> 20) & 0xfff, rs1);
  }
};

const scanWordSignals = (state: StreamScanState, word: number): void => {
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
  inspectRiscvWord(state, word);
  if (
    ((word & 0xff) === 0x36 || (word & 0xf) === 0x1) &&
    (state.buckets.has(0x3ff0_0000n) ||
      state.buckets.has(0x3ff4_0000n) ||
      state.buckets.has(0x6000_0000n))
  ) {
    state.xtensaSignals += 1;
  }
};

const appendStreamCandidates = (
  candidates: FootprintArchitectureCandidate[],
  state: StreamScanState,
  options: ParseFirmwareHardwareFootprintOptions,
): void => {
  const hint = options.architectureHint;
  if (
    state.riscvSignals >= 3 &&
    (hint === null || hint === "riscv32" || hint === "riscv64")
  ) {
    const arch: FootprintArchitecture =
      hint === "riscv64" ? "riscv64" : "riscv32";
    const base =
      options.baseAddressHint ?? state.riscvDerivedBase ?? 0x8000_0000n;
    candidates.push({
      architecture: arch,
      endianness: "little",
      candidate_base_address: formatFootprintHex(base),
      initial_stack_pointer:
        state.riscvEntrySp === null
          ? null
          : formatFootprintHex(state.riscvEntrySp),
      entry_address: formatFootprintHex(base),
      score: Math.min(95, 65 + state.riscvSignals * 4),
      basis: hint === arch ? "caller_hint" : "instruction_stream_heuristic",
      supporting_observations: [
        `Observed ${String(state.riscvSignals)} RISC-V LUI+load/store and machine-mode CSR (mtvec/mstatus/mie/pmp) idioms`,
      ],
    });
  }
  if (state.xtensaSignals >= 2 && (hint === null || hint === "xtensa")) {
    const base = options.baseAddressHint ?? 0x400d_0000n;
    candidates.push({
      architecture: "xtensa",
      endianness: "little",
      candidate_base_address: formatFootprintHex(base),
      initial_stack_pointer: null,
      entry_address: formatFootprintHex(base),
      score: Math.min(90, 60 + state.xtensaSignals * 3),
      basis: hint === "xtensa" ? "caller_hint" : "instruction_stream_heuristic",
      supporting_observations: [
        "Observed Xtensa ENTRY/L32R framing alongside Espressif peripheral bus literals",
      ],
    });
  }
  if (candidates.length === 0 && hint !== null) {
    candidates.push({
      architecture: hint,
      endianness: hint === "m68k" ? "big" : "little",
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

const buildSortedApertures = (
  buckets: ReadonlyMap<bigint, ApertureBucket>,
): FootprintMmioAperture[] => {
  const apertures: FootprintMmioAperture[] = [];
  for (const [page, b] of buckets) {
    apertures.push({
      page_base_address: formatFootprintHex(page),
      reference_count: b.count,
      distinct_offsets: [...b.offsets].sort(),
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
  const probes = buildRecommendedProbes(
    options.artifactPath,
    topCandidate,
    state.flags.vectorTable,
  );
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
    rvLuiRegs: new Map(),
    flags,
    maxApertures: options.maxApertures,
    apertureOverflowRequired: null,
    riscvSignals: 0,
    xtensaSignals: 0,
    riscvDerivedBase: null,
    riscvEntrySp: null,
  };

  for (let off = 0; off + 4 <= options.scanBytes.length; off += 4) {
    if (off > 0 && (off & 0x3fff) === 0) yield "step";
    scanWordSignals(state, readUint32At(options.scanBytes, off, true));
  }

  if (state.apertureOverflowRequired !== null) {
    return err(
      decodeLimit(
        FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
        `Observed at least ${String(state.apertureOverflowRequired)} distinct 4 KiB MMIO apertures, exceeding max_apertures (${String(options.maxApertures)}).`,
        {
          name: "max_apertures",
          maximum: options.maxApertures,
          required: state.apertureOverflowRequired,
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
