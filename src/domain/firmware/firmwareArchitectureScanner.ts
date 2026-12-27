import { boundedList, describeBoundedList } from "../boundedList.js";
import { knownCoverage } from "../coverageAccumulator.js";
import {
  FIRMWARE_DETECTOR_IDS,
  buildRawBinarySuggestion,
  cortexMBaseRationale,
  DEFAULT_FIRMWARE_ARCH_POINTER_COMPARISONS,
  elfCpuDecoderWordSize,
  MAX_FIRMWARE_ARCH_POINTER_COMPARISONS,
  type DetectorRunSummary,
  type FirmwareArchitectureCandidate,
  type FirmwareArchitectureCandidates,
} from "./firmwareArchitectureCandidates.js";
import {
  scanCortexMVectorTableCandidates,
  scanEmbeddedElfHeaders,
  scanEspImageHeaders,
  scanUImageHeaders,
  type CortexMVectorScanResult,
  ESP_IMAGE_PROBE_END,
  type EspImageHeaderMatch,
} from "./firmwareArchitectureHeaderDetectors.js";
import { ESP_CHIP_TABLE_SOURCE } from "./espChips.js";
import { ESP_IMAGE_HEADER_BYTES } from "./espImage.js";
import {
  scanElfDynamicTables,
  type ElfDynamicScanResult,
} from "./firmwareElfDynamicProbe.js";
import {
  runInstructionSignatureCensus,
  type InstructionCensusOutcome,
} from "./firmwareArchitectureInstructionCensus.js";

const emptyCandidateReport = (
  artifact: ScanFirmwareCandidatesOptions["artifact"],
): FirmwareArchitectureCandidates => ({
  artifact,
  status: "unknown",
  coverage: { status: "unknown", examined_bytes: 0, total_bytes: 0 },
  detectors: FIRMWARE_DETECTOR_IDS.map((detector) => ({
    detector,
    examined_bytes: 0,
    status: "skipped_empty" as const,
    detail: "Artifact is 0 bytes; no headers or opcodes could be examined.",
  })),
  candidates: [],
  uimage_headers: { total: 0, omitted: 0, items: [] },
  elf_census: {
    total_valid_headers: 0,
    distinct_buckets: 0,
    omitted_tallies: 0,
    consensus: "absent",
    tallies: [],
  },
  instruction_census: {
    examined_bytes: 0,
    leader_profile_id: null,
    runner_up_profile_id: null,
    margin_hits: null,
    profiles: [],
  },
  elf_dynamic_tables: { total: 0, omitted: 0, items: [] },
  limitations: [
    "File size is 0 bytes; CPU architecture and endianness are unknown.",
  ],
});

const appendElfAndUImageCandidates = (
  unranked: Omit<FirmwareArchitectureCandidate, "rank">[],
  elf: Awaited<ReturnType<typeof scanEmbeddedElfHeaders>>,
  uimage: Awaited<ReturnType<typeof scanUImageHeaders>>,
  limitations: string[],
): void => {
  if (
    (elf.consensus === "unanimous" || elf.consensus === "majority") &&
    elf.tallies[0] !== undefined
  ) {
    const top = elf.tallies[0];
    const decoderWordSize = elfCpuDecoderWordSize(
      top.cpu_family,
      top.elf_class,
      top.mips_declarations,
    );
    const ratio =
      elf.consensus === "unanimous"
        ? "All"
        : `${String(top.count)} of ${String(elf.total_valid_headers)}`;
    const mipsNote =
      top.mips_declarations === null
        ? ""
        : `, MIPS abi=${top.mips_declarations.abi}, arch_bits=${String(top.mips_declarations.arch_bits)}, isa_encoding=${top.mips_declarations.isa_encoding}, flags=${top.mips_declarations.raw_arch_abi_flags}`;
    const headerIsaMode =
      top.cpu_family === "arm" ||
      (top.mips_declarations !== null &&
        top.mips_declarations.isa_encoding !== "standard")
        ? "unknown"
        : "standard";
    unranked.push({
      cpu_family: top.cpu_family,
      isa_mode: headerIsaMode,
      word_size: decoderWordSize,
      byte_order: top.byte_order,
      detector: "embedded-elf-census",
      confidence: "observed",
      rationale: `${ratio} validated ELF headers declare e_machine ${String(top.machine)} (${top.cpu_family}, ELFCLASS${String(top.elf_class)}, ${top.byte_order}-endian${mipsNote}).`,
      locations: top.sample_locations,
      omitted_locations: top.omitted_locations,
      raw_binary_support: buildRawBinarySuggestion({
        cpuFamily: top.cpu_family,
        byteOrder: top.byte_order,
        wordSize: decoderWordSize,
        isaMode: headerIsaMode,
      }),
    });
  } else if (elf.consensus === "mixed") {
    const labels = elf.tallies.map((t) =>
      t.mips_declarations === null
        ? `${t.cpu_family}/e_machine=${String(t.machine)}/${t.byte_order} (${String(t.count)})`
        : `${t.cpu_family}/e_machine=${String(t.machine)}/${t.byte_order}/abi=${t.mips_declarations.abi}/flags=${t.mips_declarations.raw_arch_abi_flags} (${String(t.count)})`,
    );
    const preview = describeBoundedList(
      boundedList(labels, 8, elf.omitted_tallies),
      ", ",
    );
    limitations.push(
      `Embedded ELF census found ${String(elf.total_valid_headers)} valid ELF headers with no strict majority across ${String(elf.distinct_buckets)} bucket(s): ${preview}.`,
    );
  }

  for (const group of uimage.archGroups) {
    const { first, mapped } = group;
    const headerSummary =
      group.count === 1
        ? `CRC-verified U-Boot uImage header declares ih_arch ${String(first.raw_ih_arch)} (${first.ih_arch_name}), load ${first.load_address}, entry ${first.entry_point}, compression ${first.ih_comp_name}.`
        : `${String(group.count)} CRC-verified U-Boot uImage headers declare ih_arch ${String(first.raw_ih_arch)} (${first.ih_arch_name}); first header declares load ${first.load_address}, entry ${first.entry_point}, compression ${first.ih_comp_name}.`;
    const uimageIsaMode = mapped.cpuFamily === "arm" ? "unknown" : undefined;
    unranked.push({
      cpu_family: mapped.cpuFamily,
      ...(uimageIsaMode === undefined ? {} : { isa_mode: uimageIsaMode }),
      word_size: mapped.wordSize,
      byte_order: mapped.byteOrder,
      detector: "uimage-header",
      confidence: "derived",
      rationale: headerSummary,
      locations: [...group.sample_locations],
      omitted_locations: group.omitted_locations,
      raw_binary_support: buildRawBinarySuggestion({
        cpuFamily: mapped.cpuFamily,
        byteOrder: mapped.byteOrder,
        wordSize: mapped.wordSize,
        ...(uimageIsaMode === undefined ? {} : { isaMode: uimageIsaMode }),
      }),
    });
  }
};

const appendEspImageCandidates = (
  unranked: Omit<FirmwareArchitectureCandidate, "rank">[],
  esp: readonly EspImageHeaderMatch[],
): void => {
  const first = esp[0];
  if (first === undefined) return;
  unranked.push({
    cpu_family: first.isa,
    isa_mode: "standard",
    word_size: 32,
    byte_order: "little",
    detector: "esp-image-header",
    confidence: "derived",
    rationale: `ESP-IDF image header at file offset 0x${first.file_offset.toString(16)} declares chip_id 0x${first.chip_id.toString(16).padStart(4, "0")} (${first.target}, ${first.isa} in the ${ESP_CHIP_TABLE_SOURCE} chip table) and entry ${first.entry_point}. Segment load addresses, not one base, place the image; inspect_artifact reports them.`,
    locations: esp.map((match) => ({
      start: match.file_offset,
      end: match.file_offset + ESP_IMAGE_HEADER_BYTES,
    })),
    omitted_locations: 0,
    raw_binary_support: buildRawBinarySuggestion({
      cpuFamily: first.isa,
      byteOrder: "little",
      wordSize: 32,
      isaMode: "standard",
    }),
  });
};

const appendInferredCodeCandidates = (
  unranked: Omit<FirmwareArchitectureCandidate, "rank">[],
  vectorScan: CortexMVectorScanResult,
  census: InstructionCensusOutcome,
  examined: number,
  limitations: string[],
): void => {
  const firstVt = vectorScan.items[0];
  if (firstVt !== undefined) {
    const tableCountNote =
      vectorScan.total === 1
        ? ""
        : `; ${String(vectorScan.total)} tables found, and file order does not say which one to open`;
    unranked.push({
      cpu_family: "arm",
      isa_mode: "thumb",
      word_size: 32,
      byte_order: "little",
      detector: "cortex-m-vector-table",
      confidence: "inferred",
      rationale: `M-profile vector table at file offset 0x${firstVt.table_file_offset.toString(16)} with initial SP ${firstVt.initial_sp}, odd Thumb Reset ${firstVt.reset_vector}, and ${String(firstVt.valid_exception_vectors)} consistent exception vectors; ${cortexMBaseRationale(firstVt)}${tableCountNote}.`,
      locations: vectorScan.items.map((v) => ({
        start: v.table_file_offset,
        end: v.table_file_offset + 64,
      })),
      omitted_locations: vectorScan.omitted,
      load_base_candidates: [...vectorScan.items],
      raw_binary_support: buildRawBinarySuggestion({
        cpuFamily: "arm",
        byteOrder: "little",
        wordSize: 32,
        isaMode: "thumb",
        topBaseCandidate: vectorScan.total === 1 ? firstVt : "several",
      }),
    });
  }
  if (vectorScan.unplaced > 0)
    limitations.push(
      `${String(vectorScan.unplaced)} ARM M-profile vector table(s) were read but could not be placed at a load base, so they propose no candidate.`,
    );

  if (census.leader !== null) {
    const leader = census.leader;
    const runnerText =
      census.runner_up === null
        ? "no other qualifying profile"
        : `runner-up ${census.runner_up.profile_id} (${String(census.runner_up.total_hits)} hits, margin +${String(census.margin_hits ?? 0)})`;
    unranked.push({
      cpu_family: leader.cpu_family,
      isa_mode: leader.isa_mode,
      word_size: leader.word_size,
      byte_order: leader.byte_order,
      detector: "instruction-signature-census",
      confidence: "inferred",
      rationale: `Instruction prologue/return census matched ${String(leader.total_hits)} hits across ${String(leader.distinct_signatures_matched)} signature families (${String(leader.density_per_kib)} hits/KiB; ${runnerText}).`,
      locations: [{ start: 0, end: examined }],
      omitted_locations: 0,
      raw_binary_support: buildRawBinarySuggestion({
        cpuFamily: leader.cpu_family,
        byteOrder: leader.byte_order,
        wordSize: leader.word_size,
        isaMode: leader.isa_mode,
      }),
    });
  }
};

const CANCELLED_DETECTOR_DETAIL =
  "Cancelled before detector completed; no observation recorded for this detector.";

const summarizeDetectors = (options: {
  readonly examined: number;
  readonly uimageTotal: number;
  readonly esp: readonly EspImageHeaderMatch[];
  readonly elf?: Awaited<ReturnType<typeof scanEmbeddedElfHeaders>> | undefined;
  readonly vectorScan?: CortexMVectorScanResult | undefined;
  readonly census?: InstructionCensusOutcome | undefined;
  readonly dynamic?: ElfDynamicScanResult | undefined;
}): DetectorRunSummary[] => {
  const { examined, uimageTotal, esp, elf, vectorScan, census, dynamic } =
    options;
  return [
    {
      detector: "uimage-header",
      examined_bytes: examined,
      status: uimageTotal > 0 ? "matched" : "no_match",
      detail:
        uimageTotal > 0
          ? `Found ${String(uimageTotal)} CRC-verified U-Boot uImage header(s).`
          : "No CRC-verified U-Boot uImage magic (0x27051956) found.",
    },
    {
      detector: "esp-image-header",
      examined_bytes: Math.min(examined, ESP_IMAGE_PROBE_END),
      status: esp.length > 0 ? "matched" : "no_match",
      detail:
        esp.length > 0
          ? `ESP-IDF image header declares ${esp.map((match) => `${match.target} at 0x${match.file_offset.toString(16)}`).join(", ")}.`
          : "No ESP-IDF image header with a known chip_id at offset 0 or a ROM bootloader offset.",
    },
    elf === undefined
      ? {
          detector: "embedded-elf-census",
          examined_bytes: 0,
          status: "cancelled",
          detail: CANCELLED_DETECTOR_DETAIL,
        }
      : {
          detector: "embedded-elf-census",
          examined_bytes: examined,
          status:
            elf.consensus === "absent"
              ? "no_match"
              : elf.consensus === "mixed"
                ? "mixed"
                : "matched",
          detail:
            elf.total_valid_headers === 0
              ? "No valid ELF32/ELF64 headers found."
              : `Validated ${String(elf.total_valid_headers)} ELF header(s) across ${String(elf.distinct_buckets)} bucket(s)${elf.omitted_tallies > 0 ? ` (${String(elf.tallies.length)} retained, ${String(elf.omitted_tallies)} omitted)` : ""}; consensus: ${elf.consensus}.`,
        },
    vectorScan === undefined
      ? {
          detector: "cortex-m-vector-table",
          examined_bytes: 0,
          status: "cancelled",
          detail: CANCELLED_DETECTOR_DETAIL,
        }
      : {
          detector: "cortex-m-vector-table",
          examined_bytes: vectorScan.examined_bytes,
          status: vectorScan.total > 0 ? "matched" : "no_match",
          detail:
            vectorScan.total > 0
              ? `Found ${String(vectorScan.total)} candidate ARM M-profile vector table(s)${vectorScan.omitted > 0 ? ` (${String(vectorScan.items.length)} retained, ${String(vectorScan.omitted)} omitted)` : ""}${vectorScan.unplaced > 0 ? `; ${String(vectorScan.unplaced)} more could not be placed at a load base` : ""}.`
              : vectorScan.unplaced > 0
                ? `Read ${String(vectorScan.unplaced)} ARM M-profile vector table(s) that could not be placed at a load base.`
                : "No qualifying Cortex-M vector table found.",
        },
    census === undefined
      ? {
          detector: "instruction-signature-census",
          examined_bytes: 0,
          status: "cancelled",
          detail: CANCELLED_DETECTOR_DETAIL,
        }
      : {
          detector: "instruction-signature-census",
          examined_bytes: examined,
          status: census.leader !== null ? "matched" : "no_match",
          detail:
            census.leader !== null
              ? `Top profile ${census.leader.profile_id} (${String(census.leader.total_hits)} hits).`
              : "No instruction profile met the multi-signature prologue/return threshold.",
        },
    dynamic === undefined
      ? {
          detector: "elf-dynamic-table",
          examined_bytes: 0,
          status: "cancelled",
          detail: CANCELLED_DETECTOR_DETAIL,
        }
      : {
          detector: "elf-dynamic-table",
          examined_bytes: dynamic.examined_bytes,
          status: dynamic.total > 0 ? "matched" : "no_match",
          detail:
            dynamic.total > 0
              ? `Found ${String(dynamic.total)} ELF dynamic table(s) naming symbol and string tables${dynamic.omitted > 0 ? ` (${String(dynamic.items.length)} retained, ${String(dynamic.omitted)} omitted)` : ""}; ${String(dynamic.items.filter((table) => table.load_base_candidates.length > 0).length)} decode under a load base.`
              : "No terminated ELF dynamic table with DT_SYMTAB, DT_STRTAB, DT_STRSZ and DT_SYMENT found.",
        },
  ];
};

const EMPTY_ELF_CENSUS: Awaited<ReturnType<typeof scanEmbeddedElfHeaders>> = {
  total_valid_headers: 0,
  distinct_buckets: 0,
  omitted_tallies: 0,
  consensus: "absent",
  tallies: [],
};

const EMPTY_VECTOR_SCAN: CortexMVectorScanResult = {
  examined_bytes: 0,
  total: 0,
  omitted: 0,
  unplaced: 0,
  items: [],
  pointer_comparisons: { needed: 0, allowed: 0 },
};

const EMPTY_INSTRUCTION_CENSUS: InstructionCensusOutcome = {
  examined_bytes: 0,
  leader: null,
  runner_up: null,
  margin_hits: null,
  profiles: [],
};

const uncheckedPointersLimitation = (needed: number, allowed: number): string =>
  `Checking every Cortex-M load address in the examined bytes needs ${String(needed)} pointer comparisons, and max_pointer_comparisons is ${String(allowed)}, so a Cortex-M program there can be missing here. ${
    needed <= MAX_FIRMWARE_ARCH_POINTER_COMPARISONS
      ? `Raise max_pointer_comparisons to ${String(needed)}`
      : `That is above the maximum of ${String(MAX_FIRMWARE_ARCH_POINTER_COMPARISONS)}, so lower max_scan_bytes`
  }, or confirm base_address from device or build information.`;

const buildCandidateSnapshot = (options: {
  readonly artifact: ScanFirmwareCandidatesOptions["artifact"];
  readonly examined: number;
  readonly baseLimitations: readonly string[];
  readonly uimage: Awaited<ReturnType<typeof scanUImageHeaders>>;
  readonly esp: readonly EspImageHeaderMatch[];
  readonly elf?: Awaited<ReturnType<typeof scanEmbeddedElfHeaders>>;
  readonly vectorScan?: CortexMVectorScanResult;
  readonly census?: InstructionCensusOutcome;
  readonly dynamic?: ElfDynamicScanResult;
}): FirmwareArchitectureCandidates => {
  const {
    artifact,
    examined,
    baseLimitations,
    uimage,
    esp,
    elf,
    vectorScan,
    census,
    dynamic,
  } = options;
  const limitations = [...baseLimitations];
  const unranked: Omit<FirmwareArchitectureCandidate, "rank">[] = [];
  appendElfAndUImageCandidates(
    unranked,
    elf ?? EMPTY_ELF_CENSUS,
    uimage,
    limitations,
  );
  appendEspImageCandidates(unranked, esp);
  appendInferredCodeCandidates(
    unranked,
    vectorScan ?? EMPTY_VECTOR_SCAN,
    census ?? EMPTY_INSTRUCTION_CENSUS,
    examined,
    limitations,
  );
  const candidates = unranked.map((item, idx) => ({ rank: idx + 1, ...item }));
  const { needed, allowed } = (vectorScan ?? EMPTY_VECTOR_SCAN)
    .pointer_comparisons;
  const pointersChecked = needed <= allowed;
  if (!pointersChecked)
    limitations.push(uncheckedPointersLimitation(needed, allowed));
  const allDetectorsCompleted =
    elf !== undefined &&
    vectorScan !== undefined &&
    census !== undefined &&
    dynamic !== undefined;
  const detectors = summarizeDetectors({
    examined,
    uimageTotal: uimage.report.total,
    esp,
    elf,
    vectorScan,
    census,
    dynamic,
  });
  if (!allDetectorsCompleted) {
    const cancelledNames = detectors
      .filter((d) => d.status === "cancelled")
      .map((d) => d.detector);
    limitations.push(
      `Scan cancelled before ${cancelledNames.join(", ")} completed; retained results reflect completed detectors only.`,
    );
  } else if (candidates.length === 0) {
    limitations.push(
      "No verified uImage header, ESP-IDF image header, majority ELF header, Cortex-M vector table, or qualifying instruction-signature cluster matched in the examined byte range; architecture remains unknown.",
    );
  }

  return {
    artifact,
    status: candidates.length > 0 ? "candidates_found" : "unknown",
    coverage: {
      status: knownCoverage(
        allDetectorsCompleted && examined === artifact.bytes && pointersChecked,
        !allDetectorsCompleted
          ? "cancelled detector stages"
          : examined < artifact.bytes
            ? "unscanned trailing bytes"
            : "unchecked function pointers",
      ),
      examined_bytes: examined,
      total_bytes: artifact.bytes,
    },
    detectors,
    candidates,
    uimage_headers: uimage.report,
    elf_census: elf ?? EMPTY_ELF_CENSUS,
    instruction_census:
      census === undefined
        ? {
            examined_bytes: 0,
            leader_profile_id: null,
            runner_up_profile_id: null,
            margin_hits: null,
            profiles: [],
          }
        : {
            examined_bytes: census.examined_bytes,
            leader_profile_id: census.leader?.profile_id ?? null,
            runner_up_profile_id: census.runner_up?.profile_id ?? null,
            margin_hits: census.margin_hits,
            profiles: [...census.profiles],
          },
    elf_dynamic_tables:
      dynamic === undefined
        ? { total: 0, omitted: 0, items: [] }
        : {
            total: dynamic.total,
            omitted: dynamic.omitted,
            items: dynamic.items,
          },
    limitations,
  };
};

export interface ScanFirmwareCandidatesOptions {
  readonly artifact: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly prefixBytes: Buffer;
  readonly maxPointerComparisons?: number;
  readonly checkActive?: () => void;
  readonly onPartialReport?: (report: FirmwareArchitectureCandidates) => void;
}

export const scanFirmwareArchitectureCandidates = async (
  options: ScanFirmwareCandidatesOptions,
): Promise<FirmwareArchitectureCandidates> => {
  const {
    artifact,
    prefixBytes,
    maxPointerComparisons = DEFAULT_FIRMWARE_ARCH_POINTER_COMPARISONS,
    checkActive,
    onPartialReport,
  } = options;
  if (artifact.bytes === 0) return emptyCandidateReport(artifact);

  const examined = prefixBytes.length;
  const baseLimitations: string[] = [];
  if (examined < artifact.bytes) {
    baseLimitations.push(
      `Examined the leading ${String(examined)} of ${String(artifact.bytes)} bytes (max_scan_bytes); headers or code past that offset were not scanned.`,
    );
  }

  const uimage = await scanUImageHeaders(prefixBytes, examined, checkActive);
  const esp = scanEspImageHeaders(prefixBytes, artifact.bytes);
  onPartialReport?.(
    buildCandidateSnapshot({
      artifact,
      examined,
      baseLimitations,
      uimage,
      esp,
    }),
  );
  const elf = await scanEmbeddedElfHeaders(
    prefixBytes,
    examined,
    artifact.bytes,
    checkActive,
  );
  onPartialReport?.(
    buildCandidateSnapshot({
      artifact,
      examined,
      baseLimitations,
      uimage,
      esp,
      elf,
    }),
  );
  checkActive?.();
  const vectorScan = await scanCortexMVectorTableCandidates(
    prefixBytes,
    artifact.bytes,
    maxPointerComparisons,
    checkActive,
  );
  onPartialReport?.(
    buildCandidateSnapshot({
      artifact,
      examined,
      baseLimitations,
      uimage,
      esp,
      elf,
      vectorScan,
    }),
  );
  const census = await runInstructionSignatureCensus(
    prefixBytes,
    examined,
    checkActive,
  );
  onPartialReport?.(
    buildCandidateSnapshot({
      artifact,
      examined,
      baseLimitations,
      uimage,
      esp,
      elf,
      vectorScan,
      census,
    }),
  );
  checkActive?.();
  const dynamic = await scanElfDynamicTables(
    prefixBytes,
    artifact.bytes,
    checkActive,
  );

  return buildCandidateSnapshot({
    artifact,
    examined,
    baseLimitations,
    uimage,
    esp,
    elf,
    vectorScan,
    census,
    dynamic,
  });
};
