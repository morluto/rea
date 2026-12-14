import { assertArtifactReadActive } from "../../resources/index.js";
import { binaryMetadataArchitecture } from "../../domain/binaryMetadataArchitecture.js";
import {
  NATIVE_BUILD_PROVENANCE_FINDINGS,
  nativeBuildProvenanceFindingLimit,
  nativeBuildProvenanceLimitations,
  NATIVE_BUILD_PROVENANCE_SOURCES,
  nativeBuildProvenanceCoverage,
  nativeBuildProvenanceSchema,
  type NativeBuildProvenance,
  type NativeBuildProvenanceSource,
} from "../../domain/native/nativeBuildProvenance.js";
import { readBinaryContainer } from "../../domain/native/readBinaryContainer.js";
import { readArmAttributes, readElfComment } from "./ElfBuildProvenance.js";
import { createMachoBuildVersionReader } from "./MachoBuildProvenance.js";
import { readPeProvenance } from "./PeBuildProvenance.js";
import {
  latin1Bytes,
  ProvenanceFindingSink,
  provenanceStatus,
  type FileRange,
  type ProvenanceStatus,
} from "./ProvenanceFindingSink.js";
import { VERSION_STRING_CATALOG } from "./VersionStringCatalog.js";

const OPERATION = "inspect_native_build_provenance";
const DEFAULT_PAGE = 512;

/** Normalize the covered physical bytes once before catalog membership queries. */
const mergeCoveredRanges = (ranges: readonly FileRange[]): FileRange[] => {
  const merged: [number, number][] = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1);
    if (previous !== undefined && start <= previous[1])
      previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
};

const inside = (offset: number, ranges: readonly FileRange[]): boolean => {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (ranges[middle]![0] <= offset) low = middle + 1;
    else high = middle;
  }
  const range = ranges[low - 1];
  return range !== undefined && offset < range[1];
};

/**
 * Scan the whole file for the fixed version-string catalog. Ranges already
 * reported by a structured source (ELF .comment) are skipped.
 */
const readVersionStrings = (
  bytes: Buffer,
  covered: readonly FileRange[],
  sink: ProvenanceFindingSink,
  signal?: AbortSignal,
): ProvenanceStatus => {
  const text = bytes.toString("latin1");
  const excluded = mergeCoveredRanges(covered);
  for (const entry of VERSION_STRING_CATALOG) {
    assertArtifactReadActive(signal);
    const pattern = new RegExp(entry.pattern.source, entry.pattern.flags);
    for (
      let match = pattern.exec(text);
      match !== null;
      match = pattern.exec(text)
    ) {
      if (inside(match.index, excluded)) continue;
      sink.add({
        kind: entry.kind,
        source: "version_strings",
        name: entry.name(match),
        version: entry.version(match),
        value: match[0],
        meaning: null,
        confidence: entry.kind === "library" ? "derived" : "observed",
        basis: entry.basis,
        location: { offset: match.index, bytes: latin1Bytes(match[0]) },
      });
    }
  }
  return provenanceStatus("version_strings", "read");
};

const knownArchitecture = (
  architecture: string,
): NativeBuildProvenance["architecture"] => {
  const family = nativeBuildProvenanceSchema.shape.architecture.safeParse(
    binaryMetadataArchitecture(architecture),
  );
  return family.success ? family.data : null;
};

export interface NativeBuildProvenanceReadOptions {
  readonly signal?: AbortSignal | undefined;
  /** `max_structure_bytes` for the ELF directory and Mach-O load commands. */
  readonly structureBytes?: number | undefined;
  /** Zero-based index of the first returned finding (default 0). */
  readonly offset?: number | undefined;
  /** Findings returned in this page (default 512). */
  readonly limit?: number | undefined;
  /** Maximum distinct findings retained before delivery paging. */
  readonly maxFindings?: number | undefined;
}

/** Read every provenance source of one ELF, PE, or thin Mach-O image. */
export const readNativeBuildProvenance = (
  bytes: Buffer,
  artifact: NativeBuildProvenance["artifact"],
  {
    signal,
    structureBytes,
    offset = 0,
    limit = DEFAULT_PAGE,
    maxFindings = NATIVE_BUILD_PROVENANCE_FINDINGS.default_value,
  }: NativeBuildProvenanceReadOptions = {},
): NativeBuildProvenance => {
  assertArtifactReadActive(signal);
  // The shared container parser owns format identity: malformed headers fail
  // the report; universal Mach-O and other containers are typed unsupported.
  const sink = new ProvenanceFindingSink(maxFindings);
  const macho = createMachoBuildVersionReader(sink);
  const container = readBinaryContainer(
    bytes,
    OPERATION,
    structureBytes,
    macho.visit,
  );
  const covered: FileRange[] = [];
  const statuses = new Map<NativeBuildProvenanceSource, ProvenanceStatus>();
  const set = (entry: ProvenanceStatus) => statuses.set(entry.source, entry);
  if (container.format === "elf") {
    set(readElfComment(bytes, container, sink, covered));
    set(readArmAttributes(bytes, container, sink));
  }
  if (container.format === "pe") {
    const pe = readPeProvenance(bytes, container, sink);
    set(pe.linker);
    set(pe.rich);
  }
  if (container.format === "macho") set(macho.finish());
  assertArtifactReadActive(signal);
  set(readVersionStrings(bytes, covered, sink, signal));
  const page = sink.rows.slice(offset, offset + limit);
  const sources = NATIVE_BUILD_PROVENANCE_SOURCES.map(
    (source) =>
      statuses.get(source) ?? provenanceStatus(source, "not_applicable"),
  );
  return {
    artifact,
    format: container.format === "macho" ? "mach-o" : container.format,
    architecture: knownArchitecture(container.architecture),
    sources,
    findings: page,
    coverage: {
      status: nativeBuildProvenanceCoverage(sources, sink.omitted),
      total_findings: sink.rows.length,
      returned_findings: page.length,
      offset,
      limit,
      ...(sink.omitted > 0
        ? { omission_limits: [nativeBuildProvenanceFindingLimit(maxFindings)] }
        : {}),
    },
    omitted_findings: sink.omitted,
    limitations: nativeBuildProvenanceLimitations(maxFindings, sink.omitted),
  };
};
