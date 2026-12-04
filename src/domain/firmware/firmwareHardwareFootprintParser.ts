import { CoverageAccumulator } from "../coverageAccumulator.js";
import { jsonStringByteLength } from "../jsonStringByteLength.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
  MAX_FOOTPRINT_APERTURES,
  type FirmwareHardwareFootprintReport,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
  type FootprintMmioAperture,
} from "./firmwareHardwareFootprint.js";
import {
  buildRecommendedProbes,
  hasMatchedSocWatchdog,
  matchSocApertureRules,
} from "./firmwareHardwareFootprintCatalog.js";
import { probeLeadingVectorHeaders } from "./firmwareHardwareFootprintHeaders.js";
import {
  collectNonRiscvFootprintAddressesSteps,
  collectScanOmissions,
} from "./firmwareHardwareFootprintLiterals.js";
import {
  measureM68kVectorLayout,
  type M68kVectorLayout,
} from "./firmwareHardwareFootprintM68k.js";
import type { SubsystemFlags } from "./firmwareHardwareFootprintRiscv.js";
import {
  collectRiscvFootprintAperturesSteps,
  discoverRiscvStreamsSteps,
  emptySubsystemFlags,
  mergeSubsystemFlags,
  selectActiveRiscvSummary,
} from "./firmwareHardwareFootprintRiscvCandidates.js";
import {
  MAX_SAMPLED_APERTURE_OFFSETS,
  appendStreamCandidates,
  applyRetainedMmioFlags,
  buildSortedApertures,
  classifyMmioPageRole,
  createDiscoveryRangePredicate,
  discoverXtensaStreamSteps,
  resolveStreamExaminedBytes,
  type ApertureBucket,
  type StreamDiscovery,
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
  readonly baseAddress32: number;
  readonly m68kLayout: M68kVectorLayout;
  readonly imageRange: AddressRange | null;
  readonly maxApertures: number;
  readonly maxRepresentationBytes: number;
  reservedRepBytes: number;
  repBudgetExceeded: boolean;
  mmioProbeCompatible: boolean;
  maxMmioWindowInstructions: number;
  examinedBytes: number;
  scanEndRel: number;
  unexaminedGap: { readonly start: number; readonly end: number } | null;
  outOfImagePoolTargets: number;
  riscvMtvecAddress: bigint | null;
}

const inAddressRange = (range: AddressRange | null, addr: bigint): boolean =>
  range !== null && addr >= range.start && addr < range.end;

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
  mmioProbeSupported: boolean,
  options?: {
    readonly sourceArch?: FootprintArchitecture;
    readonly mmioWindowInstructions?: number | null;
  },
): void => {
  if (state.repBudgetExceeded || addr < 0n || addr > 0xffff_ffffn) return;
  if (inAddressRange(state.imageRange, addr)) return;
  const page = addr & ~0xfffn;
  const role = classifyMmioPageRole(
    page,
    options?.sourceArch ?? state.effectiveArch,
  );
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
  if (mmioProbeSupported) {
    state.mmioProbeCompatible = true;
    const win = options?.mmioWindowInstructions ?? null;
    if (win !== null && win > state.maxMmioWindowInstructions) {
      state.maxMmioWindowInstructions = win;
    }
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

const assembleFootprintReport = (
  options: ParseFirmwareHardwareFootprintOptions,
  candidates: readonly FootprintArchitectureCandidate[],
  apertures: readonly FootprintMmioAperture[],
  state: StreamScanState,
): Result<FirmwareHardwareFootprintReport, ParseFailureError<"limit">> => {
  const topCandidate = candidates[0] ?? null;
  const observedPages = new Set(state.buckets.keys());
  const socMatches = matchSocApertureRules(topCandidate, observedPages);
  const watchdogPresent =
    state.flags.watchdog || hasMatchedSocWatchdog(socMatches, observedPages);
  const probes = buildRecommendedProbes({
    artifactPath: options.artifactPath,
    artifactSizeBytes: options.artifactSizeBytes,
    scanOffset: options.scanOffset,
    topCandidate,
    hasVectorTable: state.flags.vectorTable,
    hasMmioProbeTargets: state.mmioProbeCompatible,
    mmioWindowInstructions: state.maxMmioWindowInstructions,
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
  const scanDiag = collectScanOmissions({
    scanOffset: options.scanOffset,
    artifactSizeBytes: options.artifactSizeBytes,
    availableFromOffset,
    examinedBytes: state.examinedBytes,
    scanEndRel: state.scanEndRel,
    unexaminedGap: state.unexaminedGap,
    truncatedByScanBudget: options.truncatedByScanBudget,
    outOfImagePoolTargets: state.outOfImagePoolTargets,
  });
  for (const msg of scanDiag.omissions) {
    coverageAcc.recordOmission(msg);
    limitations.push(msg);
  }
  limitations.push(...scanDiag.extraLimitations);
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
      end: options.scanOffset + state.scanEndRel,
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
      hardware_watchdog: watchdogPresent,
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

const isRiscvCompatibleArch = (arch: FootprintArchitecture | null): boolean =>
  arch === null || arch === "riscv32" || arch === "riscv64";

const discoverOptionalStreams = function* (
  options: ParseFirmwareHardwareFootprintOptions,
  isInDiscoveryRange: (addr: bigint) => boolean,
): Generator<"step", StreamDiscovery, void> {
  const hint = options.architectureHint;
  const riscv = yield* discoverRiscvStreamsSteps(options.scanBytes, hint);
  const discovery: StreamDiscovery = {
    xtensaSignals: 0,
    xtensaConsumedBytes: 0,
    espPeripheralSeen: false,
    riscv,
    riscvConsumedBytesOverride: null,
  };
  if (hint === null || hint === "xtensa") {
    const base32 = Number(
      ((options.baseAddressHint ?? 0n) + BigInt(options.scanOffset)) &
        0xffff_ffffn,
    );
    const xt = yield* discoverXtensaStreamSteps(
      options.scanBytes,
      base32,
      isInDiscoveryRange,
    );
    discovery.xtensaSignals = xt.xtensaSignals;
    discovery.xtensaConsumedBytes = xt.consumedBytes;
    discovery.espPeripheralSeen = xt.espPeripheralSeen;
  }
  return discovery;
};

const collectArchitectureApertures = function* (
  options: ParseFirmwareHardwareFootprintOptions,
  state: StreamScanState,
  discovery: StreamDiscovery,
): Generator<"step", void, void> {
  const arch = state.effectiveArch;
  const shouldStop = () => state.repBudgetExceeded;
  const nonRiscvResult = yield* collectNonRiscvFootprintAddressesSteps({
    arch,
    scanBytes: options.scanBytes,
    baseAddress32: state.baseAddress32,
    m68kLayout: state.m68kLayout,
    shouldStop,
    onAddress: (addr, supported) => recordMmioAddress(state, addr, supported),
  });
  const activeRv = selectActiveRiscvSummary(discovery.riscv, arch);
  if (
    !state.repBudgetExceeded &&
    activeRv?.mmioSeen === true &&
    isRiscvCompatibleArch(arch)
  ) {
    discovery.riscvConsumedBytesOverride =
      yield* collectRiscvFootprintAperturesSteps({
        scanBytes: options.scanBytes,
        isRv64: arch === "riscv64",
        shouldStop,
        onRecord: (addr, supported, sourceArch, mmioWindowInstructions) =>
          recordMmioAddress(state, addr, supported, {
            sourceArch,
            mmioWindowInstructions,
          }),
      });
  }
  const progress = resolveStreamExaminedBytes(
    nonRiscvResult,
    options.architectureHint,
    discovery,
    arch,
  );
  state.examinedBytes = progress.examinedBytes;
  state.scanEndRel = progress.endOffset;
  state.unexaminedGap = progress.unexaminedGap;
  state.outOfImagePoolTargets = nonRiscvResult?.outOfImagePoolTargets ?? 0;
  applyRetainedMmioFlags(state.buckets, state.flags, state.effectiveArch);
};

const createScanState = (
  options: ParseFirmwareHardwareFootprintOptions,
  flags: SubsystemFlags,
  discovery: StreamDiscovery,
  resolved: {
    readonly topCandidate: FootprintArchitectureCandidate | null;
    readonly initialReserved: number;
  },
): StreamScanState => {
  const finalArch =
    resolved.topCandidate?.architecture ?? options.architectureHint;
  const activeRv = selectActiveRiscvSummary(discovery.riscv, finalArch);
  if (activeRv !== null && isRiscvCompatibleArch(finalArch)) {
    mergeSubsystemFlags(flags, activeRv.flags);
  }
  const topBaseHex = resolved.topCandidate?.candidate_base_address ?? null;
  const topBase =
    options.baseAddressHint ??
    (topBaseHex === null ? null : BigInt(topBaseHex));
  const baseAddress32 = Number(
    ((topBase ?? 0n) + BigInt(options.scanOffset)) & 0xffff_ffffn,
  );
  const m68kLayout =
    options.scanOffset === 0 && finalArch === "m68k"
      ? measureM68kVectorLayout({
          scanBytes: options.scanBytes,
          baseAddress: topBase,
          artifactSizeBytes: options.artifactSizeBytes,
          hasVectorHeader:
            resolved.topCandidate?.architecture === "m68k" &&
            resolved.topCandidate.initial_stack_pointer !== null,
        })
      : { vectorTableBytes: 0, codeStartOffset: 0, skipCodeScan: false };
  return {
    buckets: new Map(),
    overflowPages: new Set(),
    overflowExceededMaxBudget: false,
    flags,
    effectiveArch: finalArch,
    baseAddress32,
    m68kLayout,
    imageRange: imageRangeFor(topBase, options.artifactSizeBytes),
    maxApertures: options.maxApertures,
    maxRepresentationBytes: options.maxRepresentationBytes,
    reservedRepBytes: resolved.initialReserved,
    repBudgetExceeded: false,
    mmioProbeCompatible: false,
    maxMmioWindowInstructions: 0,
    examinedBytes: 0,
    scanEndRel: 0,
    unexaminedGap: null,
    outOfImagePoolTargets: 0,
    riscvMtvecAddress:
      activeRv !== null && isRiscvCompatibleArch(finalArch)
        ? activeRv.mtvecAddress
        : null,
  };
};

const makeMaxAperturesLimitError = (
  state: StreamScanState,
  maxApertures: number,
): ParseFailureError<"limit"> => {
  const totalDistinct = state.buckets.size + state.overflowPages.size;
  return decodeLimit(
    FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
    state.overflowExceededMaxBudget
      ? `Observed more than ${String(MAX_FOOTPRINT_APERTURES)} distinct 4 KiB MMIO apertures, exceeding max_apertures (${String(maxApertures)}).`
      : `Observed ${String(totalDistinct)} distinct 4 KiB MMIO apertures, exceeding max_apertures (${String(maxApertures)}).`,
    {
      name: "max_apertures",
      maximum: maxApertures,
      required: state.overflowExceededMaxBudget
        ? MAX_FOOTPRINT_APERTURES + 1
        : totalDistinct,
    },
  );
};

export function* inspectFirmwareHardwareFootprintSteps(
  options: ParseFirmwareHardwareFootprintOptions,
): Generator<
  "step",
  Result<FirmwareHardwareFootprintReport, ParseFailureError<"limit">>,
  void
> {
  const flags = emptySubsystemFlags();
  const candidates = probeVectorHeaderCandidates(options, flags);
  const envelopeBase =
    MIN_ENVELOPE_JSON_BYTES + jsonStringByteLength(options.artifactPath);
  if (
    envelopeBase + candidates.length * MIN_CANDIDATE_JSON_BYTES >
    options.maxRepresentationBytes
  ) {
    return err(makeRepBytesLimitError(options.maxRepresentationBytes));
  }
  yield "step";

  const discovery = yield* discoverOptionalStreams(
    options,
    createDiscoveryRangePredicate(
      options.baseAddressHint,
      candidates,
      options.artifactSizeBytes,
    ),
  );
  appendStreamCandidates(candidates, discovery, options);
  const initialReserved =
    envelopeBase + candidates.length * MIN_CANDIDATE_JSON_BYTES;
  if (initialReserved > options.maxRepresentationBytes) {
    return err(makeRepBytesLimitError(options.maxRepresentationBytes));
  }

  const state = createScanState(options, flags, discovery, {
    topCandidate: candidates[0] ?? null,
    initialReserved,
  });
  yield* collectArchitectureApertures(options, state, discovery);
  if (state.repBudgetExceeded) {
    return err(makeRepBytesLimitError(options.maxRepresentationBytes));
  }
  if (state.overflowPages.size > 0 || state.overflowExceededMaxBudget) {
    return err(makeMaxAperturesLimitError(state, options.maxApertures));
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
