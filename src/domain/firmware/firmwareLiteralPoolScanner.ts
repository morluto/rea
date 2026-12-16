import { readUint32At } from "../binaryContainer.js";
import type { AnalysisInputIssue } from "../analysisErrorCore.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  type CompactCandidateBuffer,
  PoolByteBitset,
  collectA32CandidatesSteps,
  collectThumbCandidatesSteps,
  collectXtensaCandidatesSteps,
  decodeAdmittedPoolLoad,
} from "./firmwareLiteralPoolDecoders.js";
import {
  EMPTY_SVD_PERIPHERAL_PROFILE,
  createConstantClassifier,
  type ConstantClassification,
  type SvdPeripheralProfile,
} from "./firmwareLiteralPoolRegions.js";
import {
  DEFAULT_MMIO_REPRESENTATION_BYTES,
  formatHexAddress,
  isMmioRegionKind,
  type FirmwareLiteralPoolArchitecture,
  type FirmwareMmioAccess,
  type FirmwareMmioReport,
} from "./firmwareMmio.js";
import {
  buildMmioPeripheralGroups,
  maxUnnamedGroupBytes,
  MmioGroupIndex,
  mmioGroupIdentity,
} from "./firmwareMmioGroups.js";

export interface ScanFirmwareLiteralPoolsOptions {
  readonly artifact: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly fileBytes: Uint8Array;
  readonly architecture: FirmwareLiteralPoolArchitecture;
  readonly baseAddressHex: string;
  readonly scanOffset: number;
  readonly maxScanBytes: number;
  readonly mmioOnly: boolean;
  readonly maxRepresentationBytes?: number;
  readonly svdSupplied: boolean;
  readonly svdProfile?: SvdPeripheralProfile;
}

export type FirmwareLiteralPoolScanError =
  | {
      readonly kind: "input";
      readonly issues: readonly AnalysisInputIssue[];
    }
  | ParseFailureError<"limit">;

const CANDIDATE_COOPERATIVE_STEP = 16_384;
const BASE_ACCESS_JSON_BYTES = 420;
const BASE_REPORT_JSON_BYTES = 1024;
const REPRESENTATION_YIELD_BYTES = 262_144;

/** Validate caller-selected base_address and scan_offset alignment before or during scanning. */
export const validateLiteralPoolAddressAlignment = (params: {
  readonly architecture: FirmwareLiteralPoolArchitecture;
  readonly baseAddressHex: string;
  readonly scanOffset: number;
  readonly fileLength?: number;
}): {
  readonly baseAddress: number | null;
  readonly issues: readonly AnalysisInputIssue[];
} => {
  const issues: AnalysisInputIssue[] = [];
  const parsed = Number.parseInt(params.baseAddressHex.slice(2), 16);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffff_ffff) {
    issues.push({
      path: ["base_address"],
      reason: "out_of_range",
      message: `base_address ${params.baseAddressHex} is outside the 32-bit unsigned address space.`,
    });
    return { baseAddress: null, issues };
  }

  if (params.architecture === "arm-thumb") {
    if ((parsed & 1) !== 0) {
      issues.push({
        path: ["base_address"],
        reason: "invalid_value",
        message: "arm-thumb requires a 2-byte aligned base_address.",
      });
    }
    if ((params.scanOffset & 1) !== 0) {
      issues.push({
        path: ["scan_offset"],
        reason: "invalid_value",
        message: "arm-thumb requires a 2-byte aligned scan_offset.",
      });
    }
  } else if (params.architecture === "arm-a32") {
    if ((parsed & 3) !== 0) {
      issues.push({
        path: ["base_address"],
        reason: "invalid_value",
        message: "arm-a32 requires a 4-byte aligned base_address.",
      });
    }
    if ((params.scanOffset & 3) !== 0) {
      issues.push({
        path: ["scan_offset"],
        reason: "invalid_value",
        message: "arm-a32 requires a 4-byte aligned scan_offset.",
      });
    }
  }

  if (params.fileLength !== undefined) {
    if (BigInt(parsed) + BigInt(params.fileLength) > 0x1_0000_0000n) {
      issues.push({
        path: ["base_address"],
        reason: "out_of_range",
        message: `Image of ${String(params.fileLength)} bytes at ${params.baseAddressHex} wraps past the 32-bit address space.`,
      });
    }
    if (params.scanOffset > params.fileLength) {
      issues.push({
        path: ["scan_offset"],
        reason: "out_of_range",
        message: `scan_offset ${String(params.scanOffset)} exceeds the ${String(params.fileLength)}-byte firmware size.`,
      });
    }
  }

  return { baseAddress: parsed, issues };
};

function* filterPoolSlotOverlapsSteps(
  candidates: CompactCandidateBuffer,
  fileByteLength: number,
): Generator<
  "step",
  {
    readonly confirmedPoolBytes: PoolByteBitset;
    readonly retainedCount: number;
    readonly suppressedCount: number;
  },
  void
> {
  const allTargets = new PoolByteBitset(fileByteLength);
  for (let i = 0; i < candidates.length; i += 1) {
    if (i > 0 && i % CANDIDATE_COOPERATIVE_STEP === 0) yield "step";
    allTargets.markWord(candidates.poolOffsetAt(i));
  }
  const confirmedPoolBytes = new PoolByteBitset(fileByteLength);
  for (let i = 0; i < candidates.length; i += 1) {
    if (i > 0 && i % CANDIDATE_COOPERATIVE_STEP === 0) yield "step";
    const insnOff = candidates.insnOffsetAt(i);
    const insnSize = candidates.insnSizeAt(i);
    if (!allTargets.overlaps(insnOff, insnSize)) {
      confirmedPoolBytes.markWord(candidates.poolOffsetAt(i));
    }
  }
  // Count surviving entries before materializing any Reference objects or strings.
  let retainedCount = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    if (i > 0 && i % CANDIDATE_COOPERATIVE_STEP === 0) yield "step";
    if (
      !confirmedPoolBytes.overlaps(
        candidates.insnOffsetAt(i),
        candidates.insnSizeAt(i),
      )
    ) {
      retainedCount += 1;
    }
  }
  return {
    confirmedPoolBytes,
    retainedCount,
    suppressedCount: candidates.length - retainedCount,
  };
}

function* runIsaCandidateScanSteps(
  isa: FirmwareLiteralPoolArchitecture,
  fileBytes: Uint8Array,
  baseAddress: number,
  range: { readonly start: number; readonly end: number },
) {
  if (isa === "arm-thumb") {
    return yield* collectThumbCandidatesSteps(
      fileBytes,
      baseAddress,
      range.start,
      range.end,
    );
  }
  if (isa === "arm-a32") {
    return yield* collectA32CandidatesSteps(
      fileBytes,
      baseAddress,
      range.start,
      range.end,
    );
  }
  return yield* collectXtensaCandidatesSteps(
    fileBytes,
    baseAddress,
    range.start,
    range.end,
  );
}

const representationLimit = (
  required: number,
  maximum: number,
): ParseFailureError<"limit"> =>
  decodeLimit(
    "firmware-mmio",
    `Resolved literal-pool accesses, their attributions, and peripheral groups expand to ${String(required)} UTF-8 representation bytes, exceeding max_representation_bytes (${String(maximum)}).`,
    { name: "max_representation_bytes", maximum, required },
  );

interface CandidateScanContext {
  readonly candidates: CompactCandidateBuffer;
  readonly confirmedPoolBytes: PoolByteBitset;
  readonly fileBytes: Uint8Array;
  readonly isa: FirmwareLiteralPoolArchitecture;
  readonly baseAddress: number;
  readonly svdProfile: SvdPeripheralProfile;
  readonly mmioOnly: boolean;
}

const ambiguousSvdAnomaly = (address: number): string =>
  `Loaded constant ${formatHexAddress(address)} lies in more than one equal-width CMSIS-SVD peripheral; peripheral_name remains null.`;

const classificationGroup = (
  value: number,
  classified: ConstantClassification,
) =>
  mmioGroupIdentity({
    address: BigInt(value >>> 0),
    peripheralName: classified.svdPeripheral,
    peripheralBase:
      classified.svdPeripheral === null || classified.mmioBaseAddress === null
        ? null
        : BigInt(classified.mmioBaseAddress),
    architecturalBlock: classified.architecturalBlock,
    regionKind: classified.regionKind,
  });

/**
 * Measure the UTF-8 bytes of the access rows and anomalies a collection pass
 * would emit, plus an upper bound for each peripheral group they form. Name
 * byte lengths are computed once per name, not once per access.
 */
function* measureRepresentationBytesSteps(
  context: CandidateScanContext,
): Generator<"step", number, void> {
  const classify = createConstantClassifier({
    isa: context.isa,
    baseAddress: context.baseAddress,
    fileBytes: context.fileBytes.length,
    svdProfile: context.svdProfile,
  });
  const nameBytes = new Map<string, number>();
  const utf8Length = (text: string | null): number => {
    if (text === null) return 0;
    let bytes = nameBytes.get(text);
    if (bytes === undefined) {
      bytes = Buffer.byteLength(text, "utf8");
      nameBytes.set(text, bytes);
    }
    return bytes;
  };
  const groups = new MmioGroupIndex<true>();
  const ambiguous = new Set<number>();
  let totalBytes = BASE_REPORT_JSON_BYTES;
  // not-an-allowance: cooperative byte accumulator for yielding during representation measurement
  let bytesSinceYield = 0;
  for (let i = 0; i < context.candidates.length; i += 1) {
    if (
      (i > 0 && i % CANDIDATE_COOPERATIVE_STEP === 0) ||
      bytesSinceYield >= REPRESENTATION_YIELD_BYTES
    ) {
      bytesSinceYield = 0;
      yield "step";
    }
    const insnOffset = context.candidates.insnOffsetAt(i);
    const insnSize = context.candidates.insnSizeAt(i);
    if (context.confirmedPoolBytes.overlaps(insnOffset, insnSize)) continue;
    const poolOffset = context.candidates.poolOffsetAt(i);
    const loadedValue = readUint32At(context.fileBytes, poolOffset, true) ?? 0;
    const classified = classify(loadedValue);
    const isMmio = isMmioRegionKind(classified.regionKind);
    if (context.mmioOnly && !isMmio) continue;
    let rowBytes =
      BASE_ACCESS_JSON_BYTES +
      utf8Length(classified.svdPeripheral) +
      utf8Length(classified.architecturalBlock);
    if (classified.svdAmbiguous && !ambiguous.has(loadedValue)) {
      ambiguous.add(loadedValue);
      rowBytes += Buffer.byteLength(ambiguousSvdAnomaly(loadedValue)) + 8;
    }
    if (isMmio) {
      const identity = classificationGroup(loadedValue, classified);
      if (groups.get(identity) === undefined) {
        groups.set(identity, true);
        rowBytes += maxUnnamedGroupBytes(
          identity.kind === "page" ? 0 : utf8Length(identity.name),
        );
      }
    }
    totalBytes += rowBytes;
    bytesSinceYield += rowBytes;
  }
  return totalBytes;
}

function* collectAccessesSteps(context: CandidateScanContext) {
  const classify = createConstantClassifier({
    isa: context.isa,
    baseAddress: context.baseAddress,
    fileBytes: context.fileBytes.length,
    svdProfile: context.svdProfile,
  });
  const accesses: FirmwareMmioAccess[] = [];
  const anomalies: string[] = [];
  const ambiguous = new Set<number>();
  const distinctSlots = new Set<number>();
  // not-an-allowance: tally of literal-pool loads classified as MMIO
  let mmioCount = 0;
  // not-an-allowance: tally of emitted accesses matched against supplied CMSIS-SVD
  let svdMatchedCount = 0;
  // not-an-allowance: cooperative byte accumulator for yielding during access construction
  let bytesSinceYield = 0;

  for (let i = 0; i < context.candidates.length; i += 1) {
    if (
      (i > 0 && i % CANDIDATE_COOPERATIVE_STEP === 0) ||
      bytesSinceYield >= REPRESENTATION_YIELD_BYTES
    ) {
      bytesSinceYield = 0;
      yield "step" as const;
    }
    const insnOffset = context.candidates.insnOffsetAt(i);
    const insnSize = context.candidates.insnSizeAt(i);
    if (context.confirmedPoolBytes.overlaps(insnOffset, insnSize)) continue;

    const cand = decodeAdmittedPoolLoad({
      isa: context.isa,
      fileBytes: context.fileBytes,
      baseAddress: context.baseAddress,
      insnOffset,
      insnSize,
      poolOffset: context.candidates.poolOffsetAt(i),
    });
    distinctSlots.add(cand.poolOffset);
    const classified = classify(cand.loadedValue);
    const isMmio = isMmioRegionKind(classified.regionKind);
    if (isMmio) mmioCount += 1;
    if (context.mmioOnly && !isMmio) continue;
    if (classified.svdAmbiguous && !ambiguous.has(cand.loadedValue)) {
      ambiguous.add(cand.loadedValue);
      anomalies.push(ambiguousSvdAnomaly(cand.loadedValue));
    }
    bytesSinceYield +=
      BASE_ACCESS_JSON_BYTES +
      (classified.svdPeripheral?.length ?? 0) +
      (classified.architecturalBlock?.length ?? 0);
    if (classified.svdPeripheral !== null) svdMatchedCount += 1;
    accesses.push({
      instruction_offset: cand.insnOffset,
      instruction_address: formatHexAddress(cand.insnAddress),
      mnemonic: cand.mnemonic,
      address_register: cand.targetRegister,
      access_kind: "address_materialization",
      access_width_bytes: null,
      address: formatHexAddress(cand.loadedValue),
      physical_address: null,
      region_kind: classified.regionKind,
      architectural_block: classified.architecturalBlock,
      peripheral_name: classified.svdPeripheral,
      peripheral_base:
        classified.svdPeripheral === null || classified.mmioBaseAddress === null
          ? null
          : formatHexAddress(classified.mmioBaseAddress),
      register_offset: classified.svdRegisterOffset,
      register_name: null,
      source: {
        disassembly: cand.disassembly,
        pool_offset: cand.poolOffset,
        pool_address: formatHexAddress(cand.poolAddress),
      },
    });
  }

  return {
    accesses,
    anomalies,
    distinctSlotCount: distinctSlots.size,
    mmioCount,
    svdMatchedCount,
  };
}

const buildScanLimitations = (params: {
  readonly architecture: FirmwareLiteralPoolArchitecture;
  readonly scanTruncated: boolean;
  readonly scannedBytes: number;
  readonly availableFromOffset: number;
  readonly scanOffset: number;
  readonly maxScanBytes: number;
  readonly svdSupplied: boolean;
}): string[] => {
  const limitations = [
    "Linear instruction scanning without control-flow recovery may encounter inline non-pool data tables (such as switch jump tables or embedded strings); referenced 32-bit pool slots are suppressed from instruction decoding.",
    "Each literal-pool load is an address_materialization: the later access through address_register is not traced.",
  ];
  if (params.scanTruncated) {
    limitations.push(
      `Scanned ${String(params.scannedBytes)} of ${String(params.availableFromOffset)} available bytes from scan_offset ${String(params.scanOffset)} (bounded by max_scan_bytes = ${String(params.maxScanBytes)}).`,
    );
  }
  if (!params.svdSupplied) {
    limitations.push(
      params.architecture === "arm-a32"
        ? "No svd_xml profile was supplied; arm-a32 targets have SoC-defined memory maps without fixed Cortex-M PPB/peripheral addresses, so constants outside mapped_image remain unclassified."
        : "No svd_xml profile was supplied; peripheral MMIO regions outside architectural Cortex-M PPB/SCS blocks are grouped by 4 KiB page under address_map_convention.",
    );
  }
  return limitations;
};

/** Cooperative generator disassembling PC-relative literal-pool loads and classifying MMIO constants. */
export function* scanFirmwareLiteralPoolsSteps(
  options: ScanFirmwareLiteralPoolsOptions,
): Generator<
  "step",
  Result<FirmwareMmioReport, FirmwareLiteralPoolScanError>,
  void
> {
  const checked = validateLiteralPoolAddressAlignment({
    architecture: options.architecture,
    baseAddressHex: options.baseAddressHex,
    scanOffset: options.scanOffset,
    fileLength: options.fileBytes.length,
  });
  if (checked.issues.length > 0 || checked.baseAddress === null) {
    return err({ kind: "input", issues: checked.issues });
  }
  const baseAddress = checked.baseAddress;
  const svdProfile = options.svdProfile ?? EMPTY_SVD_PERIPHERAL_PROFILE;

  const availableFromOffset = Math.max(
    0,
    options.fileBytes.length - options.scanOffset,
  );
  const scanStart = Math.min(options.scanOffset, options.fileBytes.length);
  const scanEnd = Math.min(
    options.fileBytes.length,
    scanStart + options.maxScanBytes,
  );
  const scannedBytes = scanEnd - scanStart;

  const rawScan = yield* runIsaCandidateScanSteps(
    options.architecture,
    options.fileBytes,
    baseAddress,
    { start: scanStart, end: scanEnd },
  );
  const { confirmedPoolBytes, retainedCount, suppressedCount } =
    yield* filterPoolSlotOverlapsSteps(
      rawScan.candidates,
      options.fileBytes.length,
    );
  const context: CandidateScanContext = {
    candidates: rawScan.candidates,
    confirmedPoolBytes,
    fileBytes: options.fileBytes,
    isa: options.architecture,
    baseAddress,
    svdProfile,
    mmioOnly: options.mmioOnly,
  };
  const maxRepresentationBytes =
    options.maxRepresentationBytes ?? DEFAULT_MMIO_REPRESENTATION_BYTES;
  const requiredRepresentationBytes =
    yield* measureRepresentationBytesSteps(context);
  if (requiredRepresentationBytes > maxRepresentationBytes) {
    return err(
      representationLimit(requiredRepresentationBytes, maxRepresentationBytes),
    );
  }
  const collected = yield* collectAccessesSteps(context);
  // The measured total already includes each group's upper bound.
  const peripheralGroups = buildMmioPeripheralGroups(
    collected.accesses,
    () => undefined,
  );

  const scanTruncated = scannedBytes < availableFromOffset;
  const totalSuppressed = suppressedCount + rawScan.suppressedForwardOverlaps;
  return ok({
    artifact: options.artifact,
    architecture: options.architecture,
    base_address: formatHexAddress(baseAddress),
    mmio_only: options.mmioOnly,
    scan_range: { start: scanStart, end: scanEnd },
    coverage: {
      status: knownCoverage(
        !scanTruncated,
        "scan_range truncated by max_scan_bytes",
      ),
      available_from_offset_bytes: availableFromOffset,
    },
    decoder: {
      kind: "literal_pool",
      resolved_pool_loads: retainedCount,
      distinct_pool_slots: collected.distinctSlotCount,
      out_of_image_pool_targets: rawScan.outOfImageTargets,
      suppressed_pool_slot_overlaps: totalSuppressed,
    },
    counts: {
      candidate_accesses: retainedCount,
      mmio_accesses: collected.mmioCount,
      loads: 0,
      stores: 0,
      address_materializations: collected.accesses.length,
    },
    svd_profile: {
      supplied: options.svdSupplied,
      peripheral_count: svdProfile.peripheralCount,
      matched_access_count: collected.svdMatchedCount,
      exact_register_match_count: 0,
    },
    accesses: collected.accesses,
    peripheral_groups: peripheralGroups,
    anomalies: collected.anomalies,
    limitations: buildScanLimitations({
      architecture: options.architecture,
      scanTruncated,
      scannedBytes,
      availableFromOffset,
      scanOffset: options.scanOffset,
      maxScanBytes: options.maxScanBytes,
      svdSupplied: options.svdSupplied,
    }),
  });
}

/** Synchronous drain of `scanFirmwareLiteralPoolsSteps` for callers without an event loop. */
export const scanFirmwareLiteralPools = (
  options: ScanFirmwareLiteralPoolsOptions,
): Result<FirmwareMmioReport, FirmwareLiteralPoolScanError> => {
  const steps = scanFirmwareLiteralPoolsSteps(options);
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
};
