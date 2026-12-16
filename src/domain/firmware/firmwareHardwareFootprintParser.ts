import { CoverageAccumulator } from "../coverageAccumulator.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  emptySubsystemFlags,
  FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
  mergeSubsystemFlags,
  type FirmwareHardwareFootprintReport,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
  type FootprintMmioAperture,
  type SubsystemFlags,
} from "./firmwareHardwareFootprint.js";
import {
  buildRecommendedProbes,
  hasMatchedSocWatchdog,
  matchSocApertureRules,
} from "./firmwareHardwareFootprintCatalog.js";
import {
  measureCortexMVectorTableBytes,
  probeLeadingVectorHeaders,
} from "./firmwareHardwareFootprintHeaders.js";
import {
  collectNonRiscvFootprintAddressesSteps,
  collectScanOmissions,
} from "./firmwareHardwareFootprintLiterals.js";
import {
  measureM68kVectorLayout,
  type M68kVectorLayout,
} from "./firmwareHardwareFootprintM68k.js";
import {
  collectRiscvFootprintAperturesSteps,
  discoverRiscvStreamsSteps,
  selectActiveRiscvSummary,
} from "./firmwareHardwareFootprintRiscvCandidates.js";
import {
  ApertureCollection,
  MAX_SAMPLED_APERTURE_OFFSETS,
  appendStreamCandidates,
  applyRetainedMmioFlags,
  createDiscoveryRangePredicate,
  resolveStreamExaminedBytes,
  type AddressRange,
  type StreamDiscovery,
} from "./firmwareHardwareFootprintScan.js";
import { discoverXtensaStreamSteps } from "./firmwareHardwareFootprintXtensa.js";

/**
 * The report is bounded by max_apertures (at most MAX_FOOTPRINT_APERTURES pages,
 * each with at most MAX_SAMPLED_APERTURE_OFFSETS sampled offsets), so it is
 * measured once, exactly, after assembly instead of being estimated during the scan.
 */
const makeRepBytesLimitError = (
  maximum: number,
  required: number,
): ParseFailureError<"limit"> =>
  decodeLimit(
    FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
    `Hardware footprint report requires ${String(required)} UTF-8 bytes, exceeding max_representation_bytes (${String(maximum)}).`,
    { name: "max_representation_bytes", maximum, required },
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

/** Immutable scan parameters derived once candidate ranking settles. */
interface ScanContext {
  readonly effectiveArch: FootprintArchitecture | null;
  readonly baseAddress32: number;
  readonly cortexMVectorTableBytes: number;
  readonly m68kLayout: M68kVectorLayout;
  readonly imageRange: AddressRange | null;
  readonly riscvMtvecAddress: bigint | null;
}

/** Coverage and follow-up probe observations produced by the aperture scan. */
interface ScanCoverage {
  readonly examinedBytes: number;
  readonly scanEndRel: number;
  readonly unexaminedGap: {
    readonly start: number;
    readonly end: number;
  } | null;
  readonly outOfImagePoolTargets: number;
  readonly mmioProbeCompatible: boolean;
  readonly maxMmioWindowInstructions: number;
}

const collectFootprintCoverageAndLimitations = (spec: {
  readonly options: ParseFirmwareHardwareFootprintOptions;
  readonly apertures: readonly FootprintMmioAperture[];
  readonly coverage: ScanCoverage;
  readonly availableFromOffset: number;
}): {
  readonly status: FirmwareHardwareFootprintReport["coverage"]["status"];
  readonly limitations: string[];
} => {
  const coverageAcc = new CoverageAccumulator().recordComplete();
  const limitations: string[] = [
    "Hardware footprint triage derives candidate base addresses and SoC family matches from static vector headers and MMIO address-aperture signatures; exact part numbers and pinout variants require an explicit CMSIS-SVD or Devicetree profile.",
  ];
  const scanDiag = collectScanOmissions({
    scanOffset: spec.options.scanOffset,
    artifactSizeBytes: spec.options.artifactSizeBytes,
    availableFromOffset: spec.availableFromOffset,
    examinedBytes: spec.coverage.examinedBytes,
    scanEndRel: spec.coverage.scanEndRel,
    unexaminedGap: spec.coverage.unexaminedGap,
    truncatedByScanBudget: spec.options.truncatedByScanBudget,
    outOfImagePoolTargets: spec.coverage.outOfImagePoolTargets,
  });
  for (const msg of scanDiag.omissions) {
    coverageAcc.recordOmission(msg);
    limitations.push(msg);
  }
  limitations.push(...scanDiag.extraLimitations);
  let omittedOffsetTotal = 0;
  let omittedPageCount = 0;
  for (const aperture of spec.apertures) {
    omittedOffsetTotal += aperture.omitted_offset_count;
    if (aperture.omitted_offset_count > 0) omittedPageCount += 1;
  }
  if (omittedOffsetTotal > 0) {
    limitations.push(
      `Sampled the first ${String(MAX_SAMPLED_APERTURE_OFFSETS)} distinct_offsets in ${String(omittedPageCount)} MMIO aperture(s); ${String(omittedOffsetTotal)} additional distinct offset(s) are counted in omitted_offset_count.`,
    );
  }
  return { status: coverageAcc.finalizeKnown(), limitations };
};

const assembleFootprintReport = (spec: {
  readonly options: ParseFirmwareHardwareFootprintOptions;
  readonly candidates: readonly FootprintArchitectureCandidate[];
  readonly apertures: readonly FootprintMmioAperture[];
  readonly observedPages: ReadonlySet<bigint>;
  readonly flags: SubsystemFlags;
  readonly context: ScanContext;
  readonly coverage: ScanCoverage;
}): Result<FirmwareHardwareFootprintReport, ParseFailureError<"limit">> => {
  const {
    options,
    candidates,
    apertures,
    observedPages,
    flags,
    context,
    coverage,
  } = spec;
  const topCandidate = candidates[0] ?? null;
  const socMatches = matchSocApertureRules(topCandidate, observedPages);
  const watchdogPresent =
    flags.watchdog || hasMatchedSocWatchdog(socMatches, observedPages);
  const probes = buildRecommendedProbes({
    artifactPath: options.artifactPath,
    artifactSizeBytes: options.artifactSizeBytes,
    scanOffset: options.scanOffset,
    topCandidate,
    hasVectorTable: flags.vectorTable,
    hasMmioProbeTargets: coverage.mmioProbeCompatible,
    mmioWindowInstructions: coverage.maxMmioWindowInstructions,
    fpuSetup: flags.fpuSetup,
    riscvMtvecAddress: context.riscvMtvecAddress,
  });
  const availableFromOffset = Math.max(
    0,
    options.artifactSizeBytes - options.scanOffset,
  );
  const { status, limitations } = collectFootprintCoverageAndLimitations({
    options,
    apertures,
    coverage,
    availableFromOffset,
  });

  const report: FirmwareHardwareFootprintReport = {
    artifact: {
      path: options.artifactPath,
      sha256: options.artifactSha256,
      size_bytes: options.artifactSizeBytes,
    },
    scan_range: {
      start: options.scanOffset,
      end: options.scanOffset + coverage.scanEndRel,
    },
    coverage: {
      status,
      examined_bytes: coverage.examinedBytes,
      available_from_offset_bytes: availableFromOffset,
    },
    architecture_candidates: [...candidates],
    mmio_apertures: [...apertures],
    soc_family_matches: socMatches,
    active_subsystems: {
      vector_table: flags.vectorTable,
      mmio_peripherals: apertures.length > 0,
      system_timers_or_irqs: flags.timersOrIrqs,
      memory_protection_mpu_pmp: flags.mpuOrPmp,
      hardware_watchdog: watchdogPresent,
      fpu_coprocessor_setup: flags.fpuSetup,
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

const collectArchitectureApertures = function* (spec: {
  readonly options: ParseFirmwareHardwareFootprintOptions;
  readonly context: ScanContext;
  readonly apertures: ApertureCollection;
  readonly flags: SubsystemFlags;
  readonly discovery: StreamDiscovery;
}): Generator<"step", ScanCoverage, void> {
  const { options, context, apertures, flags, discovery } = spec;
  const arch = context.effectiveArch;
  // Further pages cannot change a max_apertures refusal once it is certain.
  const shouldStop = () => apertures.refusalCertain;
  let mmioProbeCompatible = false;
  let maxMmioWindowInstructions = 0;

  const nonRiscvResult = yield* collectNonRiscvFootprintAddressesSteps({
    arch,
    scanBytes: options.scanBytes,
    baseAddress32: context.baseAddress32,
    imageBaseAddress32: Number(
      (context.imageRange?.start ?? 0n) & 0xffff_ffffn,
    ),
    artifactSizeBytes: options.artifactSizeBytes,
    cortexMVectorTableBytes: context.cortexMVectorTableBytes,
    m68kLayout: context.m68kLayout,
    shouldStop,
    onAddress: (addr, supported) => {
      if (apertures.record(addr, context.imageRange, arch) && supported) {
        mmioProbeCompatible = true;
      }
    },
  });
  const activeRv = selectActiveRiscvSummary(discovery.riscv, arch);
  if (
    !apertures.refusalCertain &&
    activeRv?.mmioSeen === true &&
    isRiscvCompatibleArch(arch)
  ) {
    const rvRes = yield* collectRiscvFootprintAperturesSteps({
      scanBytes: options.scanBytes,
      scanOffset: options.scanOffset,
      artifactSizeBytes: options.artifactSizeBytes,
      candidateBaseAddress: context.imageRange?.start ?? null,
      isRv64: arch === "riscv64",
      shouldStop,
      onRecord: (addr, sourceArch) => {
        apertures.record(addr, context.imageRange, sourceArch);
      },
    });
    discovery.riscvConsumedBytesOverride = rvRes.consumedBytes;
    if (apertures.buckets.size > 0 && rvRes.mmioProbeCompatible) {
      mmioProbeCompatible = true;
      maxMmioWindowInstructions = rvRes.maxMmioWindowInstructions;
    }
  }
  const progress = resolveStreamExaminedBytes(
    nonRiscvResult,
    options.architectureHint,
    discovery,
    arch,
  );
  applyRetainedMmioFlags(apertures.buckets, flags, arch);
  return {
    examinedBytes: progress.examinedBytes,
    scanEndRel: progress.endOffset,
    unexaminedGap: progress.unexaminedGap,
    outOfImagePoolTargets: nonRiscvResult?.outOfImagePoolTargets ?? 0,
    mmioProbeCompatible,
    maxMmioWindowInstructions,
  };
};

const createScanContext = (
  options: ParseFirmwareHardwareFootprintOptions,
  flags: SubsystemFlags,
  discovery: StreamDiscovery,
  topCandidate: FootprintArchitectureCandidate | null,
): ScanContext => {
  const finalArch = topCandidate?.architecture ?? options.architectureHint;
  const activeRv = selectActiveRiscvSummary(discovery.riscv, finalArch);
  if (activeRv !== null && isRiscvCompatibleArch(finalArch)) {
    mergeSubsystemFlags(flags, activeRv.flags);
  }
  const topBaseHex = topCandidate?.candidate_base_address ?? null;
  const topBase =
    options.baseAddressHint ??
    (topBaseHex === null ? null : BigInt(topBaseHex));
  const baseAddress32 = Number(
    ((topBase ?? 0n) + BigInt(options.scanOffset)) & 0xffff_ffffn,
  );
  const cortexMVectorTableBytes =
    options.scanOffset === 0 && finalArch === "arm-thumb"
      ? measureCortexMVectorTableBytes({
          scanBytes: options.scanBytes,
          baseAddress: topBase,
          artifactSizeBytes: options.artifactSizeBytes,
          hasCortexMHeader:
            topCandidate?.architecture === "arm-thumb" &&
            topCandidate.initial_stack_pointer !== null,
        })
      : 0;
  const m68kLayout =
    options.scanOffset === 0 && finalArch === "m68k"
      ? measureM68kVectorLayout({
          scanBytes: options.scanBytes,
          baseAddress: topBase,
          artifactSizeBytes: options.artifactSizeBytes,
          hasVectorHeader:
            topCandidate?.architecture === "m68k" &&
            topCandidate.initial_stack_pointer !== null,
        })
      : { vectorTableBytes: 0, codeStartOffset: 0, skipCodeScan: false };
  return {
    effectiveArch: finalArch,
    baseAddress32,
    cortexMVectorTableBytes,
    m68kLayout,
    imageRange: imageRangeFor(topBase, options.artifactSizeBytes),
    riscvMtvecAddress:
      activeRv !== null && isRiscvCompatibleArch(finalArch)
        ? activeRv.mtvecAddress
        : null,
  };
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

  const context = createScanContext(
    options,
    flags,
    discovery,
    candidates[0] ?? null,
  );
  const apertureCollection = new ApertureCollection(options.maxApertures);
  const coverage = yield* collectArchitectureApertures({
    options,
    context,
    apertures: apertureCollection,
    flags,
    discovery,
  });
  if (apertureCollection.hasOverflow) {
    return err(apertureCollection.toLimitError());
  }

  return assembleFootprintReport({
    options,
    candidates,
    apertures: apertureCollection.toSortedApertures(),
    observedPages: new Set(apertureCollection.buckets.keys()),
    flags,
    context,
    coverage,
  });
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
