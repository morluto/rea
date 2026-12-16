import { evidenceFileTarget, type Evidence } from "../evidence.js";
import { EvidenceIntegrityError } from "../evidenceErrors.js";
import { readEvidencePayload } from "../evidenceValidation.js";
import { err, ok, type Result } from "../result.js";
import {
  sameTargetIdentity,
  type FileTargetIdentity,
} from "../targetIdentity.js";
import type { BinaryArchitecture } from "../binaryTargetTypes.js";
import { inspectMachoSchema, type InspectMacho } from "./nativeInspection.js";
import {
  machoFunctionStartsSchema,
  type MachoFunctionStarts,
} from "./machoFunctionStarts.js";
import {
  safeParseOwnedBinaryLayout,
  type BinaryLayout,
} from "./binaryLayout.js";
import { nativeExportsSchema, type NativeExports } from "./nativeExports.js";
import { nativeAddressInputSchema } from "./nativeAddress.js";
import type { NativeMatchingCheckpoint } from "./functionByteCoverage.js";

/** Artifact-bound format-owned operations that can independently corroborate symbol origin. */
export const INDEPENDENT_SYMBOL_OBSERVATION_OPERATIONS = [
  "inspect_macho",
  "inspect_macho_function_starts",
  "inspect_binary_layout",
  "inspect_native_exports",
] as const;

type IndependentSymbolObservationOperation =
  (typeof INDEPENDENT_SYMBOL_OBSERVATION_OPERATIONS)[number];

const INDEPENDENT_OPERATIONS: ReadonlySet<string> = new Set(
  INDEPENDENT_SYMBOL_OBSERVATION_OPERATIONS,
);

/** Whether an observation operation supplies independent format-owned facts rather than provider-scoped analysis. */
export const isIndependentSymbolObservationOperation = (
  operation: string,
): operation is IndependentSymbolObservationOperation =>
  INDEPENDENT_OPERATIONS.has(operation);

/** Format observation authenticated and parsed once against its inventory's exact target identity. */
export type AdmittedFormatSymbolObservation =
  | {
      readonly kind: "inspect_macho";
      readonly evidenceId: string;
      readonly report: InspectMacho;
    }
  | {
      readonly kind: "inspect_macho_function_starts";
      readonly evidenceId: string;
      readonly report: MachoFunctionStarts;
    }
  | {
      readonly kind: "inspect_binary_layout";
      readonly evidenceId: string;
      readonly report: BinaryLayout;
    }
  | {
      readonly kind: "inspect_native_exports";
      readonly evidenceId: string;
      readonly report: Extract<NativeExports, { format: "elf" }>;
    };

type FormatSymbolAdmissionFailure =
  | { readonly kind: "input"; readonly message: string }
  | { readonly kind: "integrity"; readonly error: EvidenceIntegrityError };

const ELF_LAYOUT_ARCHITECTURES: Readonly<
  Record<BinaryLayout["architecture"]["machine"], BinaryArchitecture>
> = {
  EM_X86_64: "x86_64",
  EM_AARCH64: "arm64",
  EM_386: "x86",
  EM_ARM: "arm",
  EM_MIPS: "mips",
};

const ELF_EXPORT_ARCHITECTURES: Readonly<Record<string, BinaryArchitecture>> = {
  amd64: "x86_64",
  x86_64: "x86_64",
  "386": "x86",
  x86: "x86",
  arm64: "arm64",
  arm: "arm",
  mips: "mips",
  riscv: "riscv",
  ppc: "powerpc",
  ppc64: "powerpc",
  powerpc: "powerpc",
  hexagon: "hexagon",
  xtensa: "xtensa",
};

const inputMismatch = (
  message: string,
): Result<never, FormatSymbolAdmissionFailure> =>
  err({ kind: "input", message });

const integrityFailure = (
  error: EvidenceIntegrityError,
): Result<never, FormatSymbolAdmissionFailure> =>
  err({ kind: "integrity", error });

const isMachoFormat = (
  format: string,
): format is "mach-o" | "mach-o-universal" =>
  format === "mach-o" || format === "mach-o-universal";

const machoSelectedArchitectureFamily = (
  name: string,
): BinaryArchitecture | null => {
  if (name === "i386" || name === "x86") return "x86";
  if (name === "x86_64" || name === "x86_64h") return "x86_64";
  if (name === "arm64_32" || name.startsWith("arm64_32")) return "arm64_32";
  if (
    name === "arm64" ||
    name === "arm64v8" ||
    name === "arm64e" ||
    name.startsWith("arm64e.")
  )
    return "arm64";
  if (name === "arm" || name.startsWith("armv")) return "arm";
  return null;
};

/**
 * Validate and parse one format-owned symbol observation once against the
 * inventory's exact binary identity, format, architecture and Mach-O slice.
 *
 * Contradictory internal payloads remain integrity failures; authentic records
 * describing a different target, architecture, slice or unsupported format
 * return caller-selection input failures.
 */
export const admitFormatSymbolObservation = (
  record: Evidence,
  inventory: Evidence,
): Result<AdmittedFormatSymbolObservation, FormatSymbolAdmissionFailure> => {
  const inventoryTarget = evidenceFileTarget(inventory);
  const recordTarget = evidenceFileTarget(record);
  if (inventoryTarget === undefined || recordTarget === undefined)
    return inputMismatch(
      "Select an artifact-bound format observation matching the inventory's exact target binary.",
    );
  if (recordTarget.sha256 !== inventoryTarget.sha256)
    return inputMismatch(
      "Select a format symbol observation for the inventory's exact target SHA-256.",
    );
  if (inventoryTarget.architecture === null)
    return inputMismatch(
      "Independent format symbol corroboration requires an inventory with a known target architecture.",
    );

  switch (record.operation) {
    case "inspect_macho":
      return admitInspectMacho(record, recordTarget, inventoryTarget);
    case "inspect_macho_function_starts":
      return admitMachoFunctionStarts(record, recordTarget, inventoryTarget);
    case "inspect_binary_layout":
      return admitBinaryLayout(record, recordTarget, inventoryTarget);
    case "inspect_native_exports":
      return admitNativeExports(record, recordTarget, inventoryTarget);
    default:
      return inputMismatch(
        `Unsupported independent format symbol observation ${record.operation}.`,
      );
  }
};

const admitInspectMacho = (
  record: Evidence,
  recordTarget: FileTargetIdentity,
  inventoryTarget: FileTargetIdentity,
): Result<AdmittedFormatSymbolObservation, FormatSymbolAdmissionFailure> => {
  if (!isMachoFormat(inventoryTarget.format))
    return inputMismatch(
      "inspect_macho observations apply only to Mach-O inventories.",
    );
  if (!sameTargetIdentity(recordTarget, inventoryTarget))
    return inputMismatch(
      "Select an inspect_macho observation for the inventory's exact target binary, architecture and Mach-O slice.",
    );
  const parsed = readEvidencePayload(
    inspectMachoSchema,
    record.normalized_result,
  );
  if (!parsed.ok) return integrityFailure(parsed.error);
  const report = parsed.value;
  if (report.format !== recordTarget.format)
    return integrityFailure(
      new EvidenceIntegrityError(
        "inspect_macho format disagrees with its Evidence subject format.",
      ),
    );
  if (report.selected_architecture.name !== null) {
    const selectedFamily = machoSelectedArchitectureFamily(
      report.selected_architecture.name,
    );
    if (selectedFamily !== null && selectedFamily !== recordTarget.architecture)
      return integrityFailure(
        new EvidenceIntegrityError(
          "inspect_macho selected_architecture disagrees with its Evidence subject architecture.",
        ),
      );
  }
  if (inventoryTarget.format === "mach-o-universal") {
    const selection = inventoryTarget.selection;
    if (selection?.kind !== "universal-slice")
      return inputMismatch(
        "Universal Mach-O symbol corroboration requires an exact universal-slice selection.",
      );
    const offset = report.selected_architecture.container_file_offset;
    if (offset === null)
      return inputMismatch(
        "inspect_macho did not establish the selected universal slice's container file offset.",
      );
    if (offset !== selection.offset)
      return integrityFailure(
        new EvidenceIntegrityError(
          "inspect_macho selected_architecture container_file_offset disagrees with its Evidence subject universal slice.",
        ),
      );
  } else if (
    report.selected_architecture.container_file_offset !== null &&
    report.selected_architecture.container_file_offset !== 0
  )
    return integrityFailure(
      new EvidenceIntegrityError(
        "Thin Mach-O inspect_macho observation reported a non-zero container file offset.",
      ),
    );
  return ok({
    kind: "inspect_macho",
    evidenceId: record.evidence_id,
    report,
  });
};

const admitMachoFunctionStarts = (
  record: Evidence,
  recordTarget: FileTargetIdentity,
  inventoryTarget: FileTargetIdentity,
): Result<AdmittedFormatSymbolObservation, FormatSymbolAdmissionFailure> => {
  if (!isMachoFormat(inventoryTarget.format))
    return inputMismatch(
      "inspect_macho_function_starts observations apply only to Mach-O inventories.",
    );
  if (
    recordTarget.format !== inventoryTarget.format ||
    recordTarget.architecture !== inventoryTarget.architecture
  )
    return inputMismatch(
      "Select an inspect_macho_function_starts observation matching the inventory's exact format, architecture and Mach-O slice.",
    );
  const parsed = readEvidencePayload(
    machoFunctionStartsSchema,
    record.normalized_result,
  );
  if (!parsed.ok) return integrityFailure(parsed.error);
  const report = parsed.value;
  if (
    report.artifact.sha256 !== recordTarget.sha256 ||
    report.architecture !== recordTarget.architecture
  )
    return integrityFailure(
      new EvidenceIntegrityError(
        "inspect_macho_function_starts payload identity disagrees with its Evidence subject.",
      ),
    );
  if (inventoryTarget.format === "mach-o") {
    if (report.selected_slice !== undefined)
      return integrityFailure(
        new EvidenceIntegrityError(
          "Thin Mach-O inspect_macho_function_starts observation unexpectedly carries a universal slice selection.",
        ),
      );
  } else {
    const selection = inventoryTarget.selection;
    const slice = report.selected_slice;
    if (selection?.kind !== "universal-slice" || slice === undefined)
      return inputMismatch(
        "Universal Mach-O function-starts corroboration requires an exact universal-slice selection.",
      );
    if (
      slice.container !== "fat" ||
      slice.offset !== selection.offset ||
      slice.byte_length !== selection.size ||
      (selection.cpu_type !== null && slice.cpu_type !== selection.cpu_type) ||
      (selection.cpu_subtype !== null &&
        slice.cpu_subtype !== selection.cpu_subtype)
    )
      return inputMismatch(
        "Select an inspect_macho_function_starts observation for the inventory's exact universal Mach-O slice.",
      );
  }
  return ok({
    kind: "inspect_macho_function_starts",
    evidenceId: record.evidence_id,
    report,
  });
};

const admitBinaryLayout = (
  record: Evidence,
  recordTarget: FileTargetIdentity,
  inventoryTarget: FileTargetIdentity,
): Result<AdmittedFormatSymbolObservation, FormatSymbolAdmissionFailure> => {
  if (inventoryTarget.format !== "elf")
    return inputMismatch(
      "inspect_binary_layout observations apply only to ELF inventories.",
    );
  if (!sameTargetIdentity(recordTarget, inventoryTarget))
    return inputMismatch(
      "Select an inspect_binary_layout observation matching the inventory's exact ELF target and architecture.",
    );
  const parsed = safeParseOwnedBinaryLayout(record.normalized_result);
  if (!parsed.success)
    return integrityFailure(
      new EvidenceIntegrityError(
        `Evidence validation failed: ${parsed.error.issues[0]?.message ?? "invalid inspect_binary_layout payload"}`,
      ),
    );
  const report = parsed.data;
  if (
    report.artifact.sha256 !== recordTarget.sha256 ||
    ELF_LAYOUT_ARCHITECTURES[report.architecture.machine] !==
      recordTarget.architecture
  )
    return integrityFailure(
      new EvidenceIntegrityError(
        "inspect_binary_layout payload identity disagrees with its Evidence subject.",
      ),
    );
  return ok({
    kind: "inspect_binary_layout",
    evidenceId: record.evidence_id,
    report,
  });
};

const admitNativeExports = (
  record: Evidence,
  recordTarget: FileTargetIdentity,
  inventoryTarget: FileTargetIdentity,
): Result<AdmittedFormatSymbolObservation, FormatSymbolAdmissionFailure> => {
  if (recordTarget.format !== "elf")
    return inputMismatch(
      "inspect_native_exports symbol corroboration supports ELF typed symbols only; PE export tables do not distinguish functions from data exports.",
    );
  if (
    inventoryTarget.format !== "elf" ||
    inventoryTarget.selection !== null ||
    recordTarget.selection !== null
  )
    return inputMismatch(
      "Select an ELF inspect_native_exports observation matching the inventory's exact ELF target and architecture.",
    );
  const parsed = readEvidencePayload(
    nativeExportsSchema,
    record.normalized_result,
  );
  if (!parsed.ok) return integrityFailure(parsed.error);
  const report = parsed.value;
  if (report.format !== "elf" || report.artifact.sha256 !== recordTarget.sha256)
    return integrityFailure(
      new EvidenceIntegrityError(
        "inspect_native_exports payload identity disagrees with its Evidence subject.",
      ),
    );
  const architecture = ELF_EXPORT_ARCHITECTURES[report.architecture];
  if (
    architecture === undefined ||
    architecture !== inventoryTarget.architecture
  )
    return inputMismatch(
      "Select an ELF inspect_native_exports observation matching the inventory's exact architecture.",
    );
  return ok({
    kind: "inspect_native_exports",
    evidenceId: record.evidence_id,
    report,
  });
};

/** How independent format observations characterize one exact `(address, name)` row. */
export type FormatSymbolDisposition =
  | {
      readonly status: "corroborated";
      readonly links: readonly string[];
    }
  | {
      readonly status: "non-function";
      readonly links: readonly string[];
    }
  | {
      readonly status: "conflicting";
      readonly links: readonly string[];
    }
  | {
      readonly status: "ambiguous-duplicate";
      readonly links: readonly string[];
    };

export interface FormatSymbolFacts {
  /** Exact `(address, name)` lookup, preserving address-space and source-name boundaries without composite string keys. */
  lookup(address: string, name: string): FormatSymbolDisposition | undefined;
}

const EMPTY_FORMAT_SYMBOL_FACTS: FormatSymbolFacts = {
  lookup: () => undefined,
};

const canonicalAddress = (raw: string): string | null => {
  const parsed = nativeAddressInputSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

const parseBigIntSize = (
  size: number | null,
  sizeHex: string | undefined,
): bigint | null => {
  if (sizeHex !== undefined) {
    try {
      return BigInt(sizeHex);
    } catch {
      return null;
    }
  }
  return size === null ? null : BigInt(size);
};

// Mach-O <mach-o/loader.h> section type & pure-instructions attribute.
const MACHO_SECTION_TYPE_MASK = 0xff;
const MACHO_S_REGULAR = 0x0;
const MACHO_S_ATTR_PURE_INSTRUCTIONS = 0x80000000;

interface MachoSectionInterval {
  readonly start: bigint;
  readonly end: bigint;
  readonly classification: "pure-instruction" | "non-code" | "unknown";
}

const parseMachoHexFlags = (flags: readonly string[]): number | null => {
  const hex = flags.find((flag) => /^0x[0-9a-fA-F]+$/u.test(flag));
  if (hex === undefined) return null;
  const value = Number(hex);
  return Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff
    ? value >>> 0
    : null;
};

const extractMachoSectionIntervals = async (
  report: InspectMacho,
  checkpoint: NativeMatchingCheckpoint,
): Promise<readonly MachoSectionInterval[] | null> => {
  if (!report.segments.exhaustive) return null;
  const intervals: MachoSectionInterval[] = [];
  for (const segment of report.segments.items) {
    await checkpoint(128);
    if (!segment.sections.exhaustive || segment.vm_address === null)
      return null;
    const segStart = BigInt(segment.vm_address);
    const segSize = parseBigIntSize(segment.vm_size, segment.vm_size_hex);
    if (segSize === null || segSize < 0n) return null;
    const segEnd = segStart + segSize;
    const executableSegment = segment.initial_permissions.execute === true;
    for (const section of segment.sections.items) {
      await checkpoint(128);
      if (section.address === null) return null;
      const secStart = BigInt(section.address);
      const secSize = parseBigIntSize(section.size, section.size_hex);
      if (secSize === null || secSize < 0n) return null;
      if (secSize === 0n) continue;
      const secEnd = secStart + secSize;
      const rawFlags = parseMachoHexFlags(section.flags);
      const insideSegment = secStart >= segStart && secEnd <= segEnd;
      const classification: MachoSectionInterval["classification"] =
        !executableSegment
          ? "non-code"
          : !insideSegment || rawFlags === null
            ? "unknown"
            : (rawFlags & MACHO_SECTION_TYPE_MASK) === MACHO_S_REGULAR &&
                (rawFlags & MACHO_S_ATTR_PURE_INSTRUCTIONS) !== 0
              ? "pure-instruction"
              : "non-code";
      intervals.push({ start: secStart, end: secEnd, classification });
    }
  }
  return intervals;
};

interface CombinedMachoStarts {
  readonly startAddressToEvidenceId: ReadonlyMap<string, string>;
  readonly dataInCodeRanges: readonly {
    readonly start: bigint;
    readonly end: bigint;
    readonly evidenceId: string;
  }[];
  /** True only when combined pages cover every `0..total_starts-1` index with complete decode coverage and valid anchor. */
  readonly startsComplete: boolean;
  readonly completeStartsEvidenceIds: readonly string[];
}

const combineMachoFunctionStarts = async (
  observations: readonly Extract<
    AdmittedFormatSymbolObservation,
    { kind: "inspect_macho_function_starts" }
  >[],
  checkpoint: NativeMatchingCheckpoint,
): Promise<CombinedMachoStarts> => {
  const startAddressToEvidenceId = new Map<string, string>();
  const dataInCodeRanges: {
    readonly start: bigint;
    readonly end: bigint;
    readonly evidenceId: string;
  }[] = [];
  const observedStartIndices = new Map<number, string>();
  const completeStartsIds = new Set<string>();
  let expectedTotalStarts: number | null = null;
  let sawPresentStartsPage = false;
  let completeEligible = true;

  for (const observation of observations) {
    await checkpoint();
    const { report, evidenceId } = observation;
    for (const entry of report.data_in_code_entries) {
      if (entry.vmaddr === null || entry.length <= 0) continue;
      await checkpoint(128);
      const start = BigInt(entry.vmaddr);
      dataInCodeRanges.push({
        start,
        end: start + BigInt(entry.length),
        evidenceId,
      });
    }
    if (report.function_starts.status !== "present") continue;
    const anchorValid =
      report.coverage.text_not_at_header === 0 &&
      report.coverage.missing_text_anchor === 0;
    if (report.page.kind !== "data") {
      sawPresentStartsPage = true;
      if (!anchorValid || report.coverage.status !== "complete") {
        completeEligible = false;
      } else if (expectedTotalStarts === null) {
        expectedTotalStarts = report.coverage.total_starts;
      } else if (expectedTotalStarts !== report.coverage.total_starts) {
        completeEligible = false;
      }
    }
    if (!anchorValid) continue;
    let contributedNewIndex = false;
    for (const entry of report.starts) {
      if (entry.issues.length > 0) {
        completeEligible = false;
        continue;
      }
      const address = canonicalAddress(entry.vmaddr);
      if (address === null) {
        completeEligible = false;
        continue;
      }
      if (!startAddressToEvidenceId.has(address)) {
        await checkpoint(160 + address.length * 4 + evidenceId.length * 4);
        startAddressToEvidenceId.set(address, evidenceId);
      }
      if (
        expectedTotalStarts !== null &&
        entry.index >= 0 &&
        entry.index < expectedTotalStarts
      ) {
        const existing = observedStartIndices.get(entry.index);
        if (existing === undefined) {
          await checkpoint(128 + address.length * 4);
          observedStartIndices.set(entry.index, address);
          contributedNewIndex = true;
        } else if (existing !== address) {
          completeEligible = false;
        }
      } else {
        completeEligible = false;
      }
    }
    if (
      report.page.kind !== "data" &&
      completeEligible &&
      (contributedNewIndex ||
        (expectedTotalStarts === 0 && completeStartsIds.size === 0)) &&
      !completeStartsIds.has(evidenceId)
    ) {
      await checkpoint(128 + evidenceId.length * 4);
      completeStartsIds.add(evidenceId);
    }
  }

  const startsComplete =
    sawPresentStartsPage &&
    completeEligible &&
    expectedTotalStarts !== null &&
    observedStartIndices.size === expectedTotalStarts;

  return {
    startAddressToEvidenceId,
    dataInCodeRanges,
    startsComplete,
    completeStartsEvidenceIds: startsComplete
      ? [...completeStartsIds].sort()
      : [],
  };
};

// ELF section type & flags constants.
const ELF_SHT_NULL = 0;
const ELF_SHT_SYMTAB = 2;
const ELF_SHT_NOBITS = 8;
const ELF_SHT_DYNSYM = 11;
const ELF_SHF_ALLOC_EXEC = 0x6n; // SHF_ALLOC (0x2) | SHF_EXECINSTR (0x4)
const ELF_STT_FUNC = 2;

const isElfSymbolTableType = (type: string | number): boolean =>
  type === "SHT_SYMTAB" ||
  type === ELF_SHT_SYMTAB ||
  type === "SHT_DYNSYM" ||
  type === ELF_SHT_DYNSYM;

const isElfExecutableCodeSection = (
  section: BinaryLayout["sections"][number] | undefined,
): section is BinaryLayout["sections"][number] =>
  section !== undefined &&
  section.type !== "SHT_NULL" &&
  section.type !== ELF_SHT_NULL &&
  section.type !== "SHT_NOBITS" &&
  section.type !== ELF_SHT_NOBITS &&
  section.file_backing === "file" &&
  (BigInt(section.flags) & ELF_SHF_ALLOC_EXEC) === ELF_SHF_ALLOC_EXEC;

interface SymbolEntryAccumulator {
  readonly address: string;
  readonly name: string;
  readonly functionLinks: Set<string>;
  readonly nonFunctionLinks: Set<string>;
}

/**
 * Derive exact `(address, name)` function-symbol corroboration and explicit
 * non-function / conflict / uniqueness facts from admitted format observations.
 *
 * Retains per-row links only for rows present in `inventoryRows`, charging
 * retained maps and link copies against `checkpoint` before allocation.
 */
export const extractFormatSymbolFacts = async (
  observations: readonly AdmittedFormatSymbolObservation[],
  inventoryRows: readonly {
    readonly address: string;
    readonly value: string;
  }[],
  checkpoint: NativeMatchingCheckpoint,
  providerGeneratedLinks?: (
    address: string,
    name: string,
  ) => ReadonlySet<string> | undefined,
): Promise<FormatSymbolFacts> => {
  if (observations.length === 0 || inventoryRows.length === 0)
    return EMPTY_FORMAT_SYMBOL_FACTS;

  const inventoryNames = new Set<string>();
  const inventoryNamesByAddress = new Map<string, Set<string>>();
  for (const row of inventoryRows) {
    await checkpoint(96);
    inventoryNames.add(row.value);
    let names = inventoryNamesByAddress.get(row.address);
    if (names === undefined) {
      names = new Set();
      inventoryNamesByAddress.set(row.address, names);
    }
    names.add(row.value);
  }

  const entriesByAddress = new Map<
    string,
    Map<string, SymbolEntryAccumulator>
  >();
  const inventoryFunctionAddressesByName = new Map<string, Set<string>>();
  const outsideDuplicateLinksByName = new Map<string, Set<string>>();

  const recordInventoryEntry = async (
    address: string,
    name: string,
  ): Promise<SymbolEntryAccumulator> => {
    let byName = entriesByAddress.get(address);
    if (byName === undefined) {
      await checkpoint(128 + address.length * 4);
      byName = new Map();
      entriesByAddress.set(address, byName);
    }
    let entry = byName.get(name);
    if (entry === undefined) {
      await checkpoint(192 + name.length * 4 + address.length * 4);
      entry = {
        address,
        name,
        functionLinks: new Set(),
        nonFunctionLinks: new Set(),
      };
      byName.set(name, entry);
    }
    return entry;
  };

  const addLinks = async (
    target: Set<string>,
    evidenceIds: readonly string[],
  ): Promise<void> => {
    for (const id of evidenceIds) {
      if (target.has(id)) continue;
      await checkpoint(128 + id.length * 4);
      target.add(id);
    }
  };

  const recordFunction = async (
    address: string,
    name: string,
    evidenceIds: readonly string[],
  ): Promise<void> => {
    if (!inventoryNames.has(name)) return;
    if (!inventoryNamesByAddress.get(address)?.has(name)) {
      let links = outsideDuplicateLinksByName.get(name);
      if (links === undefined) {
        await checkpoint(128 + name.length * 4);
        links = new Set();
        outsideDuplicateLinksByName.set(name, links);
      }
      await addLinks(links, evidenceIds);
      return;
    }
    const entry = await recordInventoryEntry(address, name);
    await addLinks(entry.functionLinks, evidenceIds);
    let addresses = inventoryFunctionAddressesByName.get(name);
    if (addresses === undefined) {
      await checkpoint(128 + name.length * 4);
      addresses = new Set();
      inventoryFunctionAddressesByName.set(name, addresses);
    }
    if (!addresses.has(address)) {
      await checkpoint(96 + address.length * 4);
      addresses.add(address);
    }
  };

  const recordNonFunction = async (
    address: string,
    name: string,
    evidenceIds: readonly string[],
  ): Promise<void> => {
    if (!inventoryNamesByAddress.get(address)?.has(name)) return;
    const entry = await recordInventoryEntry(address, name);
    await addLinks(entry.nonFunctionLinks, evidenceIds);
  };

  const machoStartObservations = observations.filter(
    (
      observation,
    ): observation is Extract<
      AdmittedFormatSymbolObservation,
      { kind: "inspect_macho_function_starts" }
    > => observation.kind === "inspect_macho_function_starts",
  );
  const combinedMachoStarts =
    machoStartObservations.length === 0
      ? undefined
      : await combineMachoFunctionStarts(machoStartObservations, checkpoint);

  for (const observation of observations) {
    await checkpoint();
    switch (observation.kind) {
      case "inspect_macho": {
        const intervals = await extractMachoSectionIntervals(
          observation.report,
          checkpoint,
        );
        // Unavailable or non-exhaustive layouts leave applicability unknown
        // rather than recording negative non-function facts.
        if (intervals === null) break;
        for (const item of observation.report.exports.items) {
          await checkpoint(128 + item.name.length * 2);
          if (
            item.name.length === 0 ||
            item.address === null ||
            item.reexport === true ||
            item.source !== null
          )
            continue;
          const address = canonicalAddress(item.address);
          if (address === null) continue;
          const offset = BigInt(address);
          if (offset === 0n) continue;
          const containing = intervals.filter(
            (interval) => offset >= interval.start && offset < interval.end,
          );
          if (containing.length === 0) {
            await recordNonFunction(address, item.name, [
              observation.evidenceId,
            ]);
            continue;
          }
          if (containing.length > 1) {
            if (containing.every((s) => s.classification === "non-code"))
              await recordNonFunction(address, item.name, [
                observation.evidenceId,
              ]);
            continue;
          }
          const sectionClass = containing[0]!.classification;
          if (sectionClass === "unknown") continue;
          if (sectionClass === "non-code") {
            await recordNonFunction(address, item.name, [
              observation.evidenceId,
            ]);
            continue;
          }
          // Pure-instruction section export: refine with combined
          // inspect_macho_function_starts when supplied.
          if (combinedMachoStarts === undefined) {
            await recordFunction(address, item.name, [observation.evidenceId]);
            continue;
          }
          const dataInCodeHit = combinedMachoStarts.dataInCodeRanges.find(
            (range) => offset >= range.start && offset < range.end,
          );
          if (dataInCodeHit !== undefined) {
            await recordNonFunction(address, item.name, [
              observation.evidenceId,
              dataInCodeHit.evidenceId,
            ]);
            continue;
          }
          const startEvidenceId =
            combinedMachoStarts.startAddressToEvidenceId.get(address);
          if (startEvidenceId !== undefined) {
            await recordFunction(address, item.name, [
              observation.evidenceId,
              startEvidenceId,
            ]);
            continue;
          }
          if (combinedMachoStarts.startsComplete) {
            await recordNonFunction(address, item.name, [
              observation.evidenceId,
              ...combinedMachoStarts.completeStartsEvidenceIds,
            ]);
            continue;
          }
          // Partial, truncated, absent or anchor-disputed starts cannot refute
          // a pure-instruction export; corroborate from inspect_macho alone.
          await recordFunction(address, item.name, [observation.evidenceId]);
        }
        break;
      }
      case "inspect_macho_function_starts":
        // Function-starts records carry no symbol names on their own; they
        // corroborate or refute inspect_macho exports above.
        break;
      case "inspect_binary_layout": {
        const { sections, symbols } = observation.report;
        for (const symbol of symbols) {
          await checkpoint(128 + symbol.name.display.length * 2);
          if (
            symbol.name.unknown_reason !== null ||
            symbol.name.display.length === 0 ||
            symbol.value_meaning !== "linked-virtual-address"
          )
            continue;
          const table = sections[symbol.table_index];
          if (table === undefined || !isElfSymbolTableType(table.type))
            continue;
          const address = canonicalAddress(symbol.value);
          if (address === null) continue;
          const offset = BigInt(address);
          if (offset === 0n) continue;
          const isFuncType =
            symbol.type === "STT_FUNC" || symbol.type === ELF_STT_FUNC;
          const section =
            typeof symbol.section_index === "number"
              ? sections[symbol.section_index]
              : undefined;
          if (isFuncType && section === undefined) continue;
          const sectionSize = section === undefined ? 0n : BigInt(section.size);
          const sectionStart =
            section === undefined ? 0n : BigInt(section.address);
          const insideSection =
            section !== undefined &&
            sectionSize > 0n &&
            offset >= sectionStart &&
            offset < sectionStart + sectionSize;
          if (
            isFuncType &&
            isElfExecutableCodeSection(section) &&
            insideSection
          )
            await recordFunction(address, symbol.name.display, [
              observation.evidenceId,
            ]);
          else
            await recordNonFunction(address, symbol.name.display, [
              observation.evidenceId,
            ]);
        }
        break;
      }
      case "inspect_native_exports": {
        if (observation.report.coverage.status === "unsupported") break;
        for (const item of observation.report.exports) {
          await checkpoint(128 + item.name.length * 2);
          const address = canonicalAddress(item.value);
          if (address === null || BigInt(address) === 0n) continue;
          if (item.type === "function") {
            if (item.name_utf8_decodable)
              await recordFunction(address, item.name, [
                observation.evidenceId,
              ]);
            continue;
          }
          await recordNonFunction(address, item.name, [observation.evidenceId]);
        }
        break;
      }
    }
  }

  const addChargedLinks = async (
    target: Set<string>,
    evidenceIds: Iterable<string> | undefined,
  ): Promise<void> => {
    if (evidenceIds === undefined) return;
    for (const id of evidenceIds) {
      if (target.has(id)) continue;
      await checkpoint(256 + 8 * id.length);
      target.add(id);
    }
  };

  // Precompute sibling-conflict summaries once per duplicate symbol name so
  // finalization does O(1) lookup per row instead of rescanning every same-name
  // address for each occurrence.
  type DuplicateConflictSummary = {
    readonly count: number;
    readonly singleAddress: string | null;
    readonly links: ReadonlySet<string>;
  };
  const duplicateConflictByName = new Map<string, DuplicateConflictSummary>();
  for (const [name, addresses] of inventoryFunctionAddressesByName) {
    if (addresses.size <= 1) continue;
    let count = 0;
    let singleAddress: string | null = null;
    const links = new Set<string>();
    for (const address of addresses) {
      await checkpoint(64);
      const entry = entriesByAddress.get(address)?.get(name);
      const generatedLinks = providerGeneratedLinks?.(address, name);
      const hasGenerated =
        generatedLinks !== undefined && generatedLinks.size > 0;
      if (
        entry === undefined ||
        entry.nonFunctionLinks.size > 0 ||
        hasGenerated
      ) {
        count += 1;
        singleAddress = count === 1 ? address : null;
        await addChargedLinks(links, entry?.functionLinks);
        await addChargedLinks(links, entry?.nonFunctionLinks);
        await addChargedLinks(links, generatedLinks);
      }
    }
    if (count > 0) {
      await checkpoint(256 + name.length * 4);
      duplicateConflictByName.set(name, { count, singleAddress, links });
    }
  }

  const byAddress = new Map<string, Map<string, FormatSymbolDisposition>>();
  for (const [address, entries] of entriesByAddress) {
    const dispositions = new Map<string, FormatSymbolDisposition>();
    for (const [name, entry] of entries) {
      await checkpoint(128);
      const hasFunc = entry.functionLinks.size > 0;
      const hasNonFunc = entry.nonFunctionLinks.size > 0;
      const merged = new Set<string>([
        ...entry.functionLinks,
        ...entry.nonFunctionLinks,
      ]);
      if (hasFunc && hasNonFunc) {
        const allLinks: string[] = [];
        for (const id of [...merged].sort()) {
          await checkpoint(64 + id.length * 4);
          allLinks.push(id);
        }
        dispositions.set(name, { status: "conflicting", links: allLinks });
        continue;
      }
      if (!hasFunc) {
        const allLinks: string[] = [];
        for (const id of [...merged].sort()) {
          await checkpoint(64 + id.length * 4);
          allLinks.push(id);
        }
        dispositions.set(name, { status: "non-function", links: allLinks });
        continue;
      }
      // Withhold exact-name promotion when format evidence observed this
      // function name at another address outside the supplied inventory, OR at
      // another inventory address that drops out due to a non-function or
      // provider-generated conflict, retaining every source behind the ambiguity.
      let ambiguousDuplicate = false;
      const outsideLinks = outsideDuplicateLinksByName.get(entry.name);
      if (outsideLinks !== undefined && outsideLinks.size > 0) {
        ambiguousDuplicate = true;
        await addChargedLinks(merged, outsideLinks);
      }
      const siblingConflict = duplicateConflictByName.get(entry.name);
      if (
        siblingConflict !== undefined &&
        (siblingConflict.count > 1 ||
          siblingConflict.singleAddress !== entry.address)
      ) {
        ambiguousDuplicate = true;
        await addChargedLinks(merged, siblingConflict.links);
      }
      const allLinks: string[] = [];
      for (const id of [...merged].sort()) {
        await checkpoint(64 + id.length * 4);
        allLinks.push(id);
      }
      dispositions.set(
        name,
        ambiguousDuplicate
          ? { status: "ambiguous-duplicate", links: allLinks }
          : { status: "corroborated", links: allLinks },
      );
    }
    byAddress.set(address, dispositions);
  }

  return {
    lookup: (address, name) => byAddress.get(address)?.get(name),
  };
};
