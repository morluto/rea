import { readUint32At } from "../binaryContainer.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import { jsonStringByteLength } from "../jsonStringByteLength.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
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
  matchSocApertureRules,
  probeLeadingVectorHeaders,
} from "./firmwareHardwareFootprintCatalog.js";
import {
  buildRiscvFootprintCandidate,
  walkRiscvInstructionStream,
  type RiscvFootprintState,
  type SubsystemFlags,
} from "./firmwareHardwareFootprintRiscv.js";
import {
  MAX_SAMPLED_APERTURE_OFFSETS,
  applyRetainedMmioFlags,
  buildSortedApertures,
  buildXtensaFootprintCandidate,
  classifyMmioPageRole,
  isEspPeripheralPage,
  walkXtensaInstructionStream,
  type ApertureBucket,
} from "./firmwareHardwareFootprintXtensa.js";

const MIN_ENVELOPE_JSON_BYTES = 760;
const MIN_CANDIDATE_JSON_BYTES = 180;
const MIN_APERTURE_JSON_BYTES = 152;
const MIN_OFFSET_ITEM_JSON_BYTES = 6;

const makeRepBytesLimitError = (
  maximum: number,
  exactRequired?: number,
): ParseFailureError<"limit"> =>
  decodeLimit(
    FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
    exactRequired === undefined
      ? `Hardware footprint report exceeds max_representation_bytes (${String(maximum)}).`
      : `Hardware footprint report requires ${String(exactRequired)} UTF-8 bytes, exceeding max_representation_bytes (${String(maximum)}).`,
    {
      name: "max_representation_bytes",
      maximum,
      ...(exactRequired === undefined ? {} : { required: exactRequired }),
    },
  );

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

interface AddressRange {
  readonly start: bigint;
  readonly end: bigint;
}

const imageRangeFor = (
  baseAddress: bigint | null,
  artifactSizeBytes: number,
): AddressRange | null =>
  baseAddress === null || artifactSizeBytes <= 0
    ? null
    : { start: baseAddress, end: baseAddress + BigInt(artifactSizeBytes) };

const probeVectorHeaderCandidates = (
  options: ParseFirmwareHardwareFootprintOptions,
  flags: SubsystemFlags,
): FootprintArchitectureCandidate[] => {
  const found = probeLeadingVectorHeaders(options);
  if (found.length > 0) flags.vectorTable = true;
  return found;
};

interface StreamScanState {
  readonly buckets: Map<bigint, ApertureBucket>;
  readonly overflowPages: Set<bigint>;
  overflowExceededMaxBudget: boolean;
  readonly flags: SubsystemFlags;
  readonly effectiveArch: FootprintArchitecture | null;
  readonly imageRange: AddressRange | null;
  readonly maxApertures: number;
  readonly maxRepresentationBytes: number;
  reservedRepBytes: number;
  repBudgetExceeded: boolean;
  examinedBytes: number;
  xtensaSignals: number;
  riscvSignals: number;
  riscvDerivedBase: bigint | null;
  riscvMtvecAddress: bigint | null;
  riscvEntrySp: bigint | null;
}

const recordOverflowPage = (state: StreamScanState, page: bigint): void => {
  if (state.overflowPages.has(page)) return;
  if (
    state.buckets.size + state.overflowPages.size <=
    MAX_FOOTPRINT_APERTURES
  ) {
    state.overflowPages.add(page);
  } else {
    state.overflowExceededMaxBudget = true;
  }
};

const chargeRepBytes = (state: StreamScanState, delta: number): boolean => {
  const next = state.reservedRepBytes + delta;
  state.reservedRepBytes = next;
  if (next > state.maxRepresentationBytes) {
    state.repBudgetExceeded = true;
    return false;
  }
  return true;
};

const recordMmioAddress = (
  state: StreamScanState,
  addr: bigint,
  sourceArch?: FootprintArchitecture,
): void => {
  if (state.repBudgetExceeded || addr < 0n || addr > 0xffff_ffffn) return;
  if (
    state.imageRange !== null &&
    addr >= state.imageRange.start &&
    addr < state.imageRange.end
  ) {
    return;
  }
  const page = addr & ~0xfffn;
  const role = classifyMmioPageRole(page, sourceArch ?? state.effectiveArch);
  if (role === null) return;

  let bucket = state.buckets.get(page);
  if (bucket === undefined) {
    if (state.buckets.size >= state.maxApertures) {
      recordOverflowPage(state, page);
      return;
    }
    if (!chargeRepBytes(state, MIN_APERTURE_JSON_BYTES)) return;
    bucket = { role, count: 0, offsetCounts: new Map() };
    state.buckets.set(page, bucket);
  }
  bucket.count += 1;
  const pageOff = Number(addr - page);
  const prevCnt = bucket.offsetCounts.get(pageOff);
  if (prevCnt === undefined) {
    if (
      bucket.offsetCounts.size >= 1 &&
      bucket.offsetCounts.size < MAX_SAMPLED_APERTURE_OFFSETS &&
      !chargeRepBytes(state, MIN_OFFSET_ITEM_JSON_BYTES)
    ) {
      return;
    }
    bucket.offsetCounts.set(pageOff, 1);
  } else {
    bucket.offsetCounts.set(pageOff, prevCnt + 1);
  }
};

const hasEspPeripheralEvidence = (state: StreamScanState): boolean => {
  for (const page of state.buckets.keys()) {
    if (isEspPeripheralPage(page)) return true;
  }
  for (const page of state.overflowPages) {
    if (isEspPeripheralPage(page)) return true;
  }
  return false;
};

const reconcileBucketsForTopCandidate = (
  state: StreamScanState,
  topCandidate: FootprintArchitectureCandidate | null,
  options: ParseFirmwareHardwareFootprintOptions,
): void => {
  const finalArch = topCandidate?.architecture ?? options.architectureHint;
  const topBaseHex = topCandidate?.candidate_base_address ?? null;
  const topBase =
    options.baseAddressHint ??
    (topBaseHex === null ? null : BigInt(topBaseHex));
  const finalRange = imageRangeFor(topBase, options.artifactSizeBytes);

  for (const [page, b] of state.buckets) {
    const role = classifyMmioPageRole(page, finalArch);
    if (role === null) {
      state.buckets.delete(page);
      continue;
    }
    b.role = role;
    if (finalRange !== null) {
      for (const [off, cnt] of b.offsetCounts) {
        const fullAddr = page + BigInt(off);
        if (fullAddr >= finalRange.start && fullAddr < finalRange.end) {
          b.offsetCounts.delete(off);
          b.count -= cnt;
        }
      }
      if (b.offsetCounts.size === 0) state.buckets.delete(page);
    }
  }
  for (const page of state.overflowPages) {
    if (
      classifyMmioPageRole(page, finalArch) === null ||
      (finalRange !== null &&
        page >= finalRange.start &&
        page + 0x1000n <= finalRange.end)
    ) {
      state.overflowPages.delete(page);
    }
  }
  applyRetainedMmioFlags(state.buckets, state.flags);
};

const nullableHex = (val: bigint | null): string | null =>
  val === null ? null : formatFootprintHex(val);

const appendStreamCandidates = (
  candidates: FootprintArchitectureCandidate[],
  state: StreamScanState,
  options: ParseFirmwareHardwareFootprintOptions,
): void => {
  const rv = buildRiscvFootprintCandidate({
    riscvSignals: state.riscvSignals,
    riscvDerivedBase: state.riscvDerivedBase,
    riscvEntrySp: state.riscvEntrySp,
    architectureHint: options.architectureHint,
    baseAddressHint: options.baseAddressHint,
    scanOffset: options.scanOffset,
  });
  if (rv !== null) candidates.push(rv);
  const xt = buildXtensaFootprintCandidate({
    xtensaSignals: state.xtensaSignals,
    hasEspPeripheralEvidence: hasEspPeripheralEvidence(state),
    architectureHint: options.architectureHint,
    baseAddressHint: options.baseAddressHint,
    scanOffset: options.scanOffset,
  });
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
    artifactSizeBytes: options.artifactSizeBytes,
    scanOffset: options.scanOffset,
    topCandidate,
    hasVectorTable: state.flags.vectorTable,
    fpuSetup: state.flags.fpuSetup,
    riscvMtvecAddress: state.riscvMtvecAddress,
  });
  const coverageAcc = new CoverageAccumulator().recordComplete();
  const limitations: string[] = [
    "Hardware footprint triage derives candidate base addresses and SoC family matches from static vector headers and MMIO address-aperture signatures; exact part numbers and pinout variants require an explicit CMSIS-SVD or Devicetree profile.",
  ];
  const availableFromOffset = Math.max(
    0,
    options.artifactSizeBytes - options.scanOffset,
  );
  if (state.examinedBytes < availableFromOffset) {
    const msg = options.truncatedByScanBudget
      ? `Scanned ${String(state.examinedBytes)} of ${String(availableFromOffset)} available byte(s) from offset ${String(options.scanOffset)} due to max_scan_bytes.`
      : `Skipped ${String(availableFromOffset - state.examinedBytes)} trailing byte(s) at offset ${String(options.scanOffset + state.examinedBytes)} that did not form a complete instruction.`;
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
      end: options.scanOffset + state.examinedBytes,
    },
    coverage: {
      status: coverageAcc.finalizeKnown(),
      examined_bytes: state.examinedBytes,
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

  const repBytes = jsonValueByteLength(report);
  if (repBytes > options.maxRepresentationBytes) {
    return err(
      makeRepBytesLimitError(options.maxRepresentationBytes, repBytes),
    );
  }
  return ok(report);
};

const runOptionalStreams = function* (
  options: ParseFirmwareHardwareFootprintOptions,
  state: StreamScanState,
): Generator<"step", void, void> {
  const hint = options.architectureHint;
  if (
    !state.repBudgetExceeded &&
    (hint === null || hint === "riscv32" || hint === "riscv64")
  ) {
    const rvArch: FootprintArchitecture =
      hint === "riscv64" ? "riscv64" : "riscv32";
    const rvState: RiscvFootprintState = {
      isRv64: hint === "riscv64",
      rvLuiRegs: new Map(),
      riscvSignals: 0,
      riscvDerivedBase: null,
      riscvMtvecAddress: null,
      riscvEntrySp: null,
      flags: state.flags,
      shouldStop: () => state.repBudgetExceeded,
      onMmioAddress: (addr) => recordMmioAddress(state, addr, rvArch),
    };
    const rvBytes = yield* walkRiscvInstructionStream(
      options.scanBytes,
      rvState,
    );
    if (rvBytes > state.examinedBytes) state.examinedBytes = rvBytes;
    state.riscvSignals = rvState.riscvSignals;
    state.riscvDerivedBase = rvState.riscvDerivedBase;
    state.riscvMtvecAddress = rvState.riscvMtvecAddress;
    state.riscvEntrySp = rvState.riscvEntrySp;
  }
  if (!state.repBudgetExceeded && (hint === null || hint === "xtensa")) {
    const xt = yield* walkXtensaInstructionStream(
      options.scanBytes,
      () => state.repBudgetExceeded,
    );
    state.xtensaSignals = xt.xtensaSignals;
    if (
      (hint === "xtensa" ||
        (xt.xtensaSignals >= 2 && hasEspPeripheralEvidence(state))) &&
      xt.consumedBytes > state.examinedBytes
    ) {
      state.examinedBytes = xt.consumedBytes;
    }
  }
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
  const initialReserved =
    MIN_ENVELOPE_JSON_BYTES +
    jsonStringByteLength(options.artifactPath) +
    candidates.length * MIN_CANDIDATE_JSON_BYTES;
  if (initialReserved > options.maxRepresentationBytes) {
    return err(makeRepBytesLimitError(options.maxRepresentationBytes));
  }
  yield "step";

  const alignedBytes = Math.floor(options.scanBytes.length / 4) * 4;
  const state: StreamScanState = {
    buckets: new Map(),
    overflowPages: new Set(),
    overflowExceededMaxBudget: false,
    flags,
    effectiveArch: options.architectureHint,
    imageRange: imageRangeFor(
      options.baseAddressHint,
      options.artifactSizeBytes,
    ),
    maxApertures: options.maxApertures,
    maxRepresentationBytes: options.maxRepresentationBytes,
    reservedRepBytes: initialReserved,
    repBudgetExceeded: false,
    examinedBytes: alignedBytes,
    xtensaSignals: 0,
    riscvSignals: 0,
    riscvDerivedBase: null,
    riscvMtvecAddress: null,
    riscvEntrySp: null,
  };

  for (
    let off = 0;
    off + 4 <= options.scanBytes.length && !state.repBudgetExceeded;
    off += 4
  ) {
    if (off > 0 && (off & 0x3fff) === 0) yield "step";
    recordMmioAddress(
      state,
      BigInt(readUint32At(options.scanBytes, off, true)),
    );
  }
  yield* runOptionalStreams(options, state);

  if (state.repBudgetExceeded) {
    return err(makeRepBytesLimitError(options.maxRepresentationBytes));
  }
  appendStreamCandidates(candidates, state, options);
  reconcileBucketsForTopCandidate(state, candidates[0] ?? null, options);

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
