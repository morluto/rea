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
      readonly status: "ambiguous-outside-inventory";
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
  readonly isPureInstructionCode: boolean;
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
      const isPureInstructionCode =
        executableSegment &&
        insideSegment &&
        rawFlags !== null &&
        (rawFlags & MACHO_SECTION_TYPE_MASK) === MACHO_S_REGULAR &&
        (rawFlags & MACHO_S_ATTR_PURE_INSTRUCTIONS) !== 0;
      intervals.push({ start: secStart, end: secEnd, isPureInstructionCode });
    }
  }
  return intervals;
};

interface MachoStartCorroboration {
  readonly evidenceId: string;
  readonly hasPresentStarts: boolean;
  readonly anchorValid: boolean;
  readonly validStarts: ReadonlySet<string>;
  readonly dataInCodeRanges: readonly {
    readonly start: bigint;
    readonly end: bigint;
  }[];
}

const buildMachoStartCorroboration = async (
  observation: Extract<
    AdmittedFormatSymbolObservation,
    { kind: "inspect_macho_function_starts" }
  >,
  checkpoint: NativeMatchingCheckpoint,
): Promise<MachoStartCorroboration> => {
  const { report } = observation;
  const anchorValid =
    report.coverage.text_not_at_header === 0 &&
    report.coverage.missing_text_anchor === 0;
  const validStarts = new Set<string>();
  for (const entry of report.starts) {
    await checkpoint(96);
    if (entry.issues.length > 0) continue;
    const address = canonicalAddress(entry.vmaddr);
    if (address !== null) validStarts.add(address);
  }
  const dataInCodeRanges: { start: bigint; end: bigint }[] = [];
  for (const entry of report.data_in_code_entries) {
    await checkpoint(96);
    if (entry.vmaddr === null || entry.length <= 0) continue;
    const start = BigInt(entry.vmaddr);
    dataInCodeRanges.push({ start, end: start + BigInt(entry.length) });
  }
  return {
    evidenceId: observation.evidenceId,
    hasPresentStarts: report.function_starts.status === "present",
    anchorValid,
    validStarts,
    dataInCodeRanges,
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
 */
export const extractFormatSymbolFacts = async (
  observations: readonly AdmittedFormatSymbolObservation[],
  inventoryRows: readonly {
    readonly address: string;
    readonly value: string;
  }[],
  checkpoint: NativeMatchingCheckpoint,
): Promise<FormatSymbolFacts> => {
  if (observations.length === 0) return EMPTY_FORMAT_SYMBOL_FACTS;

  const entriesByAddress = new Map<
    string,
    Map<string, SymbolEntryAccumulator>
  >();
  const functionAddressesByName = new Map<string, Set<string>>();

  const recordAddress = async (
    address: string,
    name: string,
  ): Promise<SymbolEntryAccumulator> => {
    let byName = entriesByAddress.get(address);
    if (byName === undefined) {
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

  const recordFunction = async (
    address: string,
    name: string,
    evidenceIds: readonly string[],
  ): Promise<void> => {
    const entry = await recordAddress(address, name);
    for (const id of evidenceIds) entry.functionLinks.add(id);
    let addresses = functionAddressesByName.get(name);
    if (addresses === undefined) {
      addresses = new Set();
      functionAddressesByName.set(name, addresses);
    }
    addresses.add(address);
  };

  const recordNonFunction = async (
    address: string,
    name: string,
    evidenceIds: readonly string[],
  ): Promise<void> => {
    const entry = await recordAddress(address, name);
    for (const id of evidenceIds) entry.nonFunctionLinks.add(id);
  };

  // Pre-build Mach-O function-start corroborators so inspect_macho exports can
  // be verified against LC_FUNCTION_STARTS and LC_DATA_IN_CODE when supplied.
  const machoStarts: MachoStartCorroboration[] = [];
  for (const observation of observations)
    if (observation.kind === "inspect_macho_function_starts")
      machoStarts.push(
        await buildMachoStartCorroboration(observation, checkpoint),
      );

  for (const observation of observations) {
    await checkpoint();
    switch (observation.kind) {
      case "inspect_macho": {
        const intervals = await extractMachoSectionIntervals(
          observation.report,
          checkpoint,
        );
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
          if (intervals === null) {
            await recordNonFunction(address, item.name, [
              observation.evidenceId,
            ]);
            continue;
          }
          const containing = intervals.filter(
            (interval) => offset >= interval.start && offset < interval.end,
          );
          if (
            containing.length !== 1 ||
            !containing[0]!.isPureInstructionCode
          ) {
            await recordNonFunction(address, item.name, [
              observation.evidenceId,
            ]);
            continue;
          }
          // When inspect_macho_function_starts is also supplied on this side,
          // check every supplied table: data_in_code refutes, and a present
          // LC_FUNCTION_STARTS table must explicitly list the export address.
          let rejectedByStarts = false;
          const links = [observation.evidenceId];
          for (const starts of machoStarts) {
            const inDataInCode = starts.dataInCodeRanges.some(
              (range) => offset >= range.start && offset < range.end,
            );
            if (inDataInCode) {
              rejectedByStarts = true;
              links.push(starts.evidenceId);
              continue;
            }
            if (starts.hasPresentStarts) {
              links.push(starts.evidenceId);
              if (!starts.anchorValid || !starts.validStarts.has(address))
                rejectedByStarts = true;
            }
          }
          if (rejectedByStarts)
            await recordNonFunction(address, item.name, links);
          else await recordFunction(address, item.name, links);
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
          if (item.type === "function" && item.name_utf8_decodable)
            await recordFunction(address, item.name, [observation.evidenceId]);
          else
            await recordNonFunction(address, item.name, [
              observation.evidenceId,
            ]);
        }
        break;
      }
    }
  }

  const inventoryNamesByAddress = new Map<string, Set<string>>();
  for (const row of inventoryRows) {
    let names = inventoryNamesByAddress.get(row.address);
    if (names === undefined) {
      names = new Set();
      inventoryNamesByAddress.set(row.address, names);
    }
    names.add(row.value);
  }

  const byAddress = new Map<string, Map<string, FormatSymbolDisposition>>();
  for (const [address, entries] of entriesByAddress) {
    const dispositions = new Map<string, FormatSymbolDisposition>();
    for (const [name, entry] of entries) {
      await checkpoint(96);
      const hasFunc = entry.functionLinks.size > 0;
      const hasNonFunc = entry.nonFunctionLinks.size > 0;
      const allLinks = [
        ...new Set([...entry.functionLinks, ...entry.nonFunctionLinks]),
      ].sort();
      if (hasFunc && hasNonFunc) {
        dispositions.set(name, { status: "conflicting", links: allLinks });
        continue;
      }
      if (!hasFunc) {
        dispositions.set(name, { status: "non-function", links: allLinks });
        continue;
      }
      // If format evidence observes the same function symbol name at another
      // address that is absent from the supplied provider inventory, withhold
      // exact-name promotion so a binary-wide duplicate name cannot masquerade as unique.
      const observedAddresses = functionAddressesByName.get(entry.name);
      let duplicateOutsideInventory = false;
      if (observedAddresses !== undefined && observedAddresses.size > 1) {
        for (const otherAddress of observedAddresses) {
          if (
            otherAddress !== entry.address &&
            !inventoryNamesByAddress.get(otherAddress)?.has(entry.name)
          ) {
            duplicateOutsideInventory = true;
            break;
          }
        }
      }
      dispositions.set(
        name,
        duplicateOutsideInventory
          ? { status: "ambiguous-outside-inventory", links: allLinks }
          : { status: "corroborated", links: allLinks },
      );
    }
    byAddress.set(address, dispositions);
  }

  return {
    lookup: (address, name) => byAddress.get(address)?.get(name),
  };
};
