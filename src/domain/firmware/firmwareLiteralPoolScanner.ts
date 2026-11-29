import { readUint32At } from "../binaryContainer.js";
import type { AnalysisInputIssue } from "../analysisErrorCore.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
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
  formatHex32,
  formatHexCompact,
  type SvdPeripheralProfile,
} from "./firmwareLiteralPoolRegions.js";
import {
  DEFAULT_LITERAL_POOL_MAX_REPRESENTATION_BYTES,
  type FirmwareLiteralPoolIsa,
  type FirmwareLiteralPoolsReport,
  type LiteralPoolAttributionBasis,
  type LiteralPoolMmioSummary,
  type LiteralPoolReference,
  type LiteralPoolRegionKind,
} from "./firmwareLiteralPools.js";

export interface ScanFirmwareLiteralPoolsOptions {
  readonly artifact: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly fileBytes: Uint8Array;
  readonly isa: FirmwareLiteralPoolIsa;
  readonly baseAddressHex: string;
  readonly scanOffset: number;
  readonly maxScanBytes: number;
  readonly maxReferences: number;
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

interface MmioAccumulator {
  readonly groupKey: string;
  readonly regionKind: LiteralPoolRegionKind;
  readonly basis: LiteralPoolAttributionBasis;
  readonly baseAddress: number;
  readonly svdPeripheral: string | null;
  readonly architecturalBlock: string | null;
  // not-an-allowance: observed count of literal-pool loads targeting this MMIO group
  referenceCount: number;
  readonly constants: Set<string>;
  readonly sampleInstructions: string[];
}

const SAMPLE_ADDRESS_DISPLAY_COUNT = 6;
const DISTINCT_CONSTANT_DISPLAY_COUNT = 16;
const CANDIDATE_COOPERATIVE_STEP = 16_384;
const BASE_REFERENCE_JSON_BYTES = 260;
const BASE_MMIO_SUMMARY_JSON_BYTES = 260;
const REPRESENTATION_YIELD_BYTES = 262_144;

/** Validate caller-selected base_address and scan_offset alignment before or during scanning. */
export const validateLiteralPoolAddressAlignment = (params: {
  readonly isa: FirmwareLiteralPoolIsa;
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

  if (params.isa === "arm-thumb") {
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
  } else if (params.isa === "arm-a32") {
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

interface MmioGroupMaps {
  readonly svdGroups: Map<string, MmioAccumulator>;
  readonly archGroups: Map<string, MmioAccumulator>;
  readonly pageGroups: Map<number, MmioAccumulator>;
  readonly allGroups: MmioAccumulator[];
}

const createMmioGroupMaps = (): MmioGroupMaps => ({
  svdGroups: new Map<string, MmioAccumulator>(),
  archGroups: new Map<string, MmioAccumulator>(),
  pageGroups: new Map<number, MmioAccumulator>(),
  allGroups: [],
});

const recordMmioSummary = (
  maps: MmioGroupMaps,
  reference: LiteralPoolReference,
  mmioBaseAddress: number,
): void => {
  let acc: MmioAccumulator | undefined;
  if (reference.svd_peripheral !== null) {
    acc = maps.svdGroups.get(reference.svd_peripheral);
    if (acc === undefined) {
      acc = {
        groupKey: `svd:${reference.svd_peripheral}`,
        regionKind: reference.region_kind,
        basis: reference.basis,
        baseAddress: mmioBaseAddress,
        svdPeripheral: reference.svd_peripheral,
        architecturalBlock: reference.architectural_block,
        referenceCount: 0,
        constants: new Set<string>(),
        sampleInstructions: [],
      };
      maps.svdGroups.set(reference.svd_peripheral, acc);
      maps.allGroups.push(acc);
    }
  } else if (reference.architectural_block !== null) {
    acc = maps.archGroups.get(reference.architectural_block);
    if (acc === undefined) {
      acc = {
        groupKey: `arch:${reference.architectural_block}`,
        regionKind: reference.region_kind,
        basis: reference.basis,
        baseAddress: mmioBaseAddress,
        svdPeripheral: reference.svd_peripheral,
        architecturalBlock: reference.architectural_block,
        referenceCount: 0,
        constants: new Set<string>(),
        sampleInstructions: [],
      };
      maps.archGroups.set(reference.architectural_block, acc);
      maps.allGroups.push(acc);
    }
  } else {
    acc = maps.pageGroups.get(mmioBaseAddress);
    if (acc === undefined) {
      acc = {
        groupKey: `page:${formatHex32(mmioBaseAddress)}`,
        regionKind: reference.region_kind,
        basis: reference.basis,
        baseAddress: mmioBaseAddress,
        svdPeripheral: null,
        architecturalBlock: null,
        referenceCount: 0,
        constants: new Set<string>(),
        sampleInstructions: [],
      };
      maps.pageGroups.set(mmioBaseAddress, acc);
      maps.allGroups.push(acc);
    }
  }
  acc.referenceCount += 1;
  if (acc.constants.size < DISTINCT_CONSTANT_DISPLAY_COUNT) {
    acc.constants.add(reference.loaded_value);
  }
  if (acc.sampleInstructions.length < SAMPLE_ADDRESS_DISPLAY_COUNT) {
    acc.sampleInstructions.push(reference.instruction_address);
  }
};

const buildMmioSummaryList = (
  groups: readonly MmioAccumulator[],
): LiteralPoolMmioSummary[] =>
  [...groups]
    .sort(
      (a, b) =>
        b.referenceCount - a.referenceCount ||
        compareUnicodeCodePoints(a.groupKey, b.groupKey),
    )
    .map((group) => ({
      group_key: group.groupKey,
      region_kind: group.regionKind,
      basis: group.basis,
      base_address: formatHex32(group.baseAddress),
      svd_peripheral: group.svdPeripheral,
      architectural_block: group.architecturalBlock,
      reference_count: group.referenceCount,
      distinct_constants: [...group.constants].sort(compareUnicodeCodePoints),
      sample_instruction_addresses: group.sampleInstructions,
    }));

const buildScanLimitations = (params: {
  readonly isa: FirmwareLiteralPoolIsa;
  readonly scanTruncated: boolean;
  readonly scannedBytes: number;
  readonly availableFromOffset: number;
  readonly scanOffset: number;
  readonly maxScanBytes: number;
  readonly svdSupplied: boolean;
}): string[] => {
  const limitations = [
    "Linear instruction scanning without control-flow recovery may encounter inline non-pool data tables (such as switch jump tables or embedded strings); referenced 32-bit pool slots are suppressed from instruction decoding.",
  ];
  if (params.scanTruncated) {
    limitations.push(
      `Scanned ${String(params.scannedBytes)} of ${String(params.availableFromOffset)} available bytes from scan_offset ${String(params.scanOffset)} (bounded by max_scan_bytes = ${String(params.maxScanBytes)}).`,
    );
  }
  if (!params.svdSupplied) {
    limitations.push(
      params.isa === "arm-a32"
        ? "No svd_xml profile was supplied; arm-a32 targets have SoC-defined memory maps without fixed Cortex-M PPB/peripheral addresses, so constants outside mapped_image remain unclassified."
        : "No svd_xml profile was supplied; peripheral MMIO regions outside architectural Cortex-M PPB/SCS blocks are grouped by 4 KiB page under address_map_convention.",
    );
  }
  return limitations;
};

function* runIsaCandidateScanSteps(
  isa: FirmwareLiteralPoolIsa,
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

function* measureRepresentationBytesSteps(params: {
  readonly candidates: CompactCandidateBuffer;
  readonly confirmedPoolBytes: PoolByteBitset;
  readonly fileBytes: Uint8Array;
  readonly isa: FirmwareLiteralPoolIsa;
  readonly baseAddress: number;
  readonly svdProfile: SvdPeripheralProfile;
}): Generator<"step", number, void> {
  const classify = createConstantClassifier({
    isa: params.isa,
    baseAddress: params.baseAddress,
    fileBytes: params.fileBytes.length,
    svdProfile: params.svdProfile,
  });
  const utf8LengthCache = new Map<string, number>();
  const utf8Length = (text: string | null): number => {
    if (text === null) return 0;
    const cached = utf8LengthCache.get(text);
    if (cached !== undefined) return cached;
    const len = Buffer.byteLength(text, "utf8");
    utf8LengthCache.set(text, len);
    return len;
  };
  const seenSvdPeripherals = new Set<string>();
  const seenArchBlocks = new Set<string>();
  const seenPages = new Set<number>();
  let totalBytes = 512;
  // not-an-allowance: cooperative byte accumulator for yielding during representation measurement
  let bytesSinceYield = 0;

  for (let i = 0; i < params.candidates.length; i += 1) {
    if (
      (i > 0 && i % CANDIDATE_COOPERATIVE_STEP === 0) ||
      bytesSinceYield >= REPRESENTATION_YIELD_BYTES
    ) {
      bytesSinceYield = 0;
      yield "step";
    }
    const insnOffset = params.candidates.insnOffsetAt(i);
    const insnSize = params.candidates.insnSizeAt(i);
    if (params.confirmedPoolBytes.overlaps(insnOffset, insnSize)) continue;

    const poolOffset = params.candidates.poolOffsetAt(i);
    const loadedValue = readUint32At(params.fileBytes, poolOffset, true) ?? 0;
    const classified = classify(loadedValue);
    const svdBytes = utf8Length(classified.svdPeripheral);
    const archBytes = utf8Length(classified.architecturalBlock);
    const refBytes = BASE_REFERENCE_JSON_BYTES + svdBytes + archBytes;
    totalBytes += refBytes;
    bytesSinceYield += refBytes;

    if (classified.mmioBaseAddress !== null) {
      let isNewGroup = false;
      if (classified.svdPeripheral !== null) {
        if (!seenSvdPeripherals.has(classified.svdPeripheral)) {
          seenSvdPeripherals.add(classified.svdPeripheral);
          isNewGroup = true;
        }
      } else if (classified.architecturalBlock !== null) {
        if (!seenArchBlocks.has(classified.architecturalBlock)) {
          seenArchBlocks.add(classified.architecturalBlock);
          isNewGroup = true;
        }
      } else if (!seenPages.has(classified.mmioBaseAddress)) {
        seenPages.add(classified.mmioBaseAddress);
        isNewGroup = true;
      }
      if (isNewGroup) {
        const groupBytes =
          BASE_MMIO_SUMMARY_JSON_BYTES + 2 * svdBytes + 2 * archBytes;
        totalBytes += groupBytes;
        bytesSinceYield += groupBytes;
      }
    }
  }
  return totalBytes;
}

function* classifyAndCollectReferencesSteps(params: {
  readonly candidates: CompactCandidateBuffer;
  readonly confirmedPoolBytes: PoolByteBitset;
  readonly fileBytes: Uint8Array;
  readonly isa: FirmwareLiteralPoolIsa;
  readonly baseAddress: number;
  readonly svdProfile: SvdPeripheralProfile;
}) {
  const classify = createConstantClassifier({
    isa: params.isa,
    baseAddress: params.baseAddress,
    fileBytes: params.fileBytes.length,
    svdProfile: params.svdProfile,
  });
  const references: LiteralPoolReference[] = [];
  const distinctSlots = new Set<number>();
  const mmioGroups = createMmioGroupMaps();
  // not-an-allowance: tally of literal-pool loads classified as peripheral/PPB MMIO
  let mmioLoadCount = 0;
  // not-an-allowance: tally of literal-pool loads matched against supplied CMSIS-SVD
  let svdMatchedLoadCount = 0;
  // not-an-allowance: cooperative byte accumulator for yielding during Reference construction
  let bytesSinceYield = 0;

  for (let i = 0; i < params.candidates.length; i += 1) {
    if (
      (i > 0 && i % CANDIDATE_COOPERATIVE_STEP === 0) ||
      bytesSinceYield >= REPRESENTATION_YIELD_BYTES
    ) {
      bytesSinceYield = 0;
      yield "step" as const;
    }
    const insnOffset = params.candidates.insnOffsetAt(i);
    const insnSize = params.candidates.insnSizeAt(i);
    if (params.confirmedPoolBytes.overlaps(insnOffset, insnSize)) continue;

    const cand = decodeAdmittedPoolLoad({
      isa: params.isa,
      fileBytes: params.fileBytes,
      baseAddress: params.baseAddress,
      insnOffset,
      insnSize,
      poolOffset: params.candidates.poolOffsetAt(i),
    });
    distinctSlots.add(cand.poolOffset);
    const classified = classify(cand.loadedValue);
    bytesSinceYield +=
      BASE_REFERENCE_JSON_BYTES +
      (classified.svdPeripheral?.length ?? 0) +
      (classified.architecturalBlock?.length ?? 0);
    const ref: LiteralPoolReference = {
      instruction_offset: cand.insnOffset,
      instruction_address: formatHexCompact(cand.insnAddress),
      mnemonic: cand.mnemonic,
      target_register: cand.targetRegister,
      disassembly: cand.disassembly,
      pool_offset: cand.poolOffset,
      pool_address: formatHexCompact(cand.poolAddress),
      loaded_value: formatHex32(cand.loadedValue),
      region_kind: classified.regionKind,
      basis: classified.basis,
      architectural_block: classified.architecturalBlock,
      svd_peripheral: classified.svdPeripheral,
      svd_register_offset: classified.svdRegisterOffset,
    };
    if (classified.svdPeripheral !== null) svdMatchedLoadCount += 1;
    if (classified.mmioBaseAddress !== null) {
      mmioLoadCount += 1;
      recordMmioSummary(mmioGroups, ref, classified.mmioBaseAddress);
    }
    references.push(ref);
  }

  return {
    references,
    distinctSlotCount: distinctSlots.size,
    mmioGroups: mmioGroups.allGroups,
    mmioLoadCount,
    svdMatchedLoadCount,
  };
}

/** Cooperative generator disassembling PC-relative literal-pool loads and classifying MMIO constants. */
export function* scanFirmwareLiteralPoolsSteps(
  options: ScanFirmwareLiteralPoolsOptions,
): Generator<
  "step",
  Result<FirmwareLiteralPoolsReport, FirmwareLiteralPoolScanError>,
  void
> {
  const checked = validateLiteralPoolAddressAlignment({
    isa: options.isa,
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
    options.isa,
    options.fileBytes,
    baseAddress,
    { start: scanStart, end: scanEnd },
  );
  const { confirmedPoolBytes, retainedCount, suppressedCount } =
    yield* filterPoolSlotOverlapsSteps(
      rawScan.candidates,
      options.fileBytes.length,
    );
  if (retainedCount > options.maxReferences) {
    return err(
      decodeLimit(
        "firmware-literal-pools",
        `Scanned window resolved ${String(retainedCount)} literal-pool loads, exceeding max_references (${String(options.maxReferences)}).`,
        {
          name: "max_references",
          maximum: options.maxReferences,
          required: retainedCount,
        },
      ),
    );
  }
  const maxRepresentationBytes =
    options.maxRepresentationBytes ??
    DEFAULT_LITERAL_POOL_MAX_REPRESENTATION_BYTES;
  const requiredRepresentationBytes = yield* measureRepresentationBytesSteps({
    candidates: rawScan.candidates,
    confirmedPoolBytes,
    fileBytes: options.fileBytes,
    isa: options.isa,
    baseAddress,
    svdProfile,
  });
  if (requiredRepresentationBytes > maxRepresentationBytes) {
    return err(
      decodeLimit(
        "firmware-literal-pools",
        `Resolved literal-pool references and SVD/MMIO attributions expand to ${String(requiredRepresentationBytes)} UTF-8 representation bytes, exceeding max_representation_bytes (${String(maxRepresentationBytes)}).`,
        {
          name: "max_representation_bytes",
          maximum: maxRepresentationBytes,
          required: requiredRepresentationBytes,
        },
      ),
    );
  }
  const collected = yield* classifyAndCollectReferencesSteps({
    candidates: rawScan.candidates,
    confirmedPoolBytes,
    fileBytes: options.fileBytes,
    isa: options.isa,
    baseAddress,
    svdProfile,
  });

  const scanTruncated = scannedBytes < availableFromOffset;
  const totalSuppressed = suppressedCount + rawScan.suppressedForwardOverlaps;
  return ok({
    artifact: options.artifact,
    isa: options.isa,
    base_address: formatHexCompact(baseAddress),
    scan_range: { start: scanStart, end: scanEnd, scanned_bytes: scannedBytes },
    coverage: {
      status: knownCoverage(
        !scanTruncated,
        "scan_range truncated by max_scan_bytes",
      ),
      available_from_offset_bytes: availableFromOffset,
      retained_references: collected.references.length,
      omitted_references: 0,
    },
    counts: {
      resolved_pool_loads: retainedCount,
      distinct_pool_slots: collected.distinctSlotCount,
      mmio_pool_loads: collected.mmioLoadCount,
      out_of_image_pool_targets: rawScan.outOfImageTargets,
      suppressed_pool_slot_overlaps: totalSuppressed,
    },
    svd_profile: {
      supplied: options.svdSupplied,
      peripheral_count: svdProfile.peripheralCount,
      matched_load_count: collected.svdMatchedLoadCount,
    },
    mmio_summary: buildMmioSummaryList(collected.mmioGroups),
    references: collected.references,
    limitations: buildScanLimitations({
      isa: options.isa,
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
): Result<FirmwareLiteralPoolsReport, FirmwareLiteralPoolScanError> => {
  const steps = scanFirmwareLiteralPoolsSteps(options);
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
};
