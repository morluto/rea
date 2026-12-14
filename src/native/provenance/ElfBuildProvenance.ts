import { readLeb128, ULEB64 } from "../../domain/leb128.js";
import { elfSectionFitsFile } from "../../domain/native/elfImage.js";
import {
  BinaryReader,
  type BinaryContainer,
  type ImageSection,
} from "../../domain/binaryContainer.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../../domain/parseFailure.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import {
  latin1Bytes,
  provenanceStatus,
  type FileRange,
  type ProvenanceFindingSink,
  type ProvenanceStatus,
} from "./ProvenanceFindingSink.js";

const EM_ARM = 40;
const SHT_ARM_ATTRIBUTES = 0x70000003;
const SHT_NOBITS = 8;
const ATTRIBUTES_FORMAT = "Arm build attributes";

type ElfSection = Extract<ImageSection, { format: "elf" }>;

const elfSections = (
  container: BinaryContainer,
  match: (section: ElfSection) => boolean,
): ElfSection[] =>
  container.sections.filter(
    (section): section is ElfSection =>
      section.format === "elf" && match(section),
  );

/** Keep unreadable siblings visible even when another section yielded findings. */
const sectionStatus = (
  source: "elf_comment" | "arm_attributes",
  statuses: readonly ProvenanceStatus[],
): ProvenanceStatus => {
  const status = statuses.some((entry) => entry.status === "malformed")
    ? "malformed"
    : statuses.some((entry) => entry.status === "not_examined")
      ? "not_examined"
      : statuses.some((entry) => entry.status === "read")
        ? "read"
        : "absent";
  const notes = [
    ...new Set(
      statuses.flatMap((entry) => (entry.note === null ? [] : [entry.note])),
    ),
  ];
  return provenanceStatus(
    source,
    status,
    notes.length === 0 ? null : notes.join(" "),
  );
};

/**
 * NUL-terminated strings of a byte range, with their file offsets, one at a
 * time: a section of many short strings never becomes one large array.
 */
function* cStrings(
  bytes: Buffer,
  start: number,
  end: number,
): Generator<{ readonly offset: number; readonly text: string }> {
  const section = bytes.subarray(start, end);
  let cursor = 0;
  while (cursor < section.length) {
    let stop = section.indexOf(0, cursor);
    if (stop === -1) stop = section.length;
    if (stop > cursor)
      yield {
        offset: start + cursor,
        text: section.toString("latin1", cursor, stop),
      };
    cursor = stop + 1;
  }
}

/**
 * A section the image directory does not list. The shared ELF reader drops
 * unnamed sections when the name table is unreadable, so an unlisted section
 * is absent only when every name was decoded.
 */
const missingSection = (
  container: BinaryContainer,
  source: "elf_comment" | "arm_attributes",
  label: string,
): ProvenanceStatus =>
  container.section_names_limitation === undefined
    ? provenanceStatus(source, "absent")
    : provenanceStatus(
        source,
        "not_examined",
        `Section names are unavailable, so whether ${label} is present is unknown: ${container.section_names_limitation}`,
      );

/**
 * Why a present section has no bytes to read, or null when it has them.
 * Compressed bytes are not examined; a declared range outside the file is
 * malformed; an empty or SHT_NOBITS section holds nothing.
 */
const unreadableSection = (
  section: ElfSection,
  label: string,
  fileLength: number,
): {
  readonly status: "not_examined" | "malformed" | "absent";
  readonly note: string;
} | null => {
  if (section.type === SHT_NOBITS || section.declared_range.size === 0n)
    return {
      status: "absent",
      note: "The " + label + " section has no file bytes.",
    };
  if (!elfSectionFitsFile(section, fileLength))
    return {
      status: "malformed",
      note: "The " + label + " section declares bytes outside the file.",
    };
  if (section.compressed)
    return {
      status: "not_examined",
      note: `The ${label} section is SHF_COMPRESSED; compressed sections are not inflated.`,
    };
  if (section.file_backed && section.size > 0) return null;
  if (section.type !== SHT_NOBITS && section.declared_range.size > 0n)
    return {
      status: "malformed",
      note: `The ${label} section declares bytes outside the file.`,
    };
  return {
    status: "absent",
    note: `The ${label} section has no file bytes.`,
  };
};

export interface ToolchainIdent {
  readonly kind: "compiler" | "linker";
  readonly name: string;
  readonly version: string | null;
}

const IDENT_FORMATS: readonly {
  readonly pattern: RegExp;
  readonly kind: ToolchainIdent["kind"];
  readonly name: string;
  readonly group: number;
}[] = [
  {
    pattern: /^GCC: \(([^)]*)\) (\d+(?:\.\d+){0,2})\b/,
    kind: "compiler",
    name: "GCC",
    group: 2,
  },
  {
    pattern:
      /\bclang version (\d+\.\d+\.\d+[a-z]{0,8}(?:-[0-9A-Za-z.+~]{1,48})?)/,
    kind: "compiler",
    name: "Clang",
    group: 1,
  },
  {
    pattern: /^rustc version (\d+\.\d+\.\d+(?:-[0-9A-Za-z.]{1,32})?)/,
    kind: "compiler",
    name: "rustc",
    group: 1,
  },
  {
    pattern: /^Linker: LLD (\d+\.\d+\.\d+)/,
    kind: "linker",
    name: "LLD",
    group: 1,
  },
  {
    pattern: /^GNU gold \([^)]*\) (\d+\.\d+(?:\.\d+)?)/,
    kind: "linker",
    name: "GNU gold",
    group: 1,
  },
];

/** Classify one compiler or linker identification string. */
export const classifyToolchainIdent = (text: string): ToolchainIdent => {
  for (const format of IDENT_FORMATS) {
    const match = format.pattern.exec(text);
    if (match !== null)
      return {
        kind: format.kind,
        name: format.name,
        version: match[format.group] ?? null,
      };
  }
  return {
    kind: "compiler",
    name: "unclassified toolchain ident",
    version: null,
  };
};

/** Compiler and linker strings of the ELF .comment section. */
const readElfCommentSection = (
  bytes: Buffer,
  section: ElfSection,
  sink: ProvenanceFindingSink,
  covered: FileRange[],
  decoded: Set<string>,
): ProvenanceStatus => {
  const unreadable = unreadableSection(section, ".comment", bytes.length);
  if (unreadable !== null)
    return provenanceStatus("elf_comment", unreadable.status, unreadable.note);
  const end = section.offset + section.size;
  const key = section.offset + ":" + end;
  if (decoded.has(key)) return provenanceStatus("elf_comment", "read");
  decoded.add(key);
  covered.push([section.offset, end]);
  for (const entry of cStrings(bytes, section.offset, end)) {
    const text = entry.text.trim();
    if (text.length === 0) continue;
    const ident = classifyToolchainIdent(text);
    sink.add({
      kind: ident.kind,
      source: "elf_comment",
      name: ident.name,
      version: ident.version,
      value: text,
      meaning: null,
      confidence: "observed",
      basis: "ELF .comment section string",
      location: { offset: entry.offset, bytes: latin1Bytes(entry.text) },
    });
  }
  return provenanceStatus("elf_comment", "read");
};

export const readElfComment = (
  bytes: Buffer,
  container: BinaryContainer,
  sink: ProvenanceFindingSink,
  covered: FileRange[],
): ProvenanceStatus => {
  const sections = elfSections(
    container,
    (section) => section.name === ".comment",
  );
  const decoded = new Set<string>();
  return sections.length === 0
    ? missingSection(container, "elf_comment", ".comment")
    : sectionStatus(
        "elf_comment",
        sections.map((section) =>
          readElfCommentSection(bytes, section, sink, covered, decoded),
        ),
      );
};

interface ArmTag {
  readonly name: string;
  readonly type: "uleb" | "ntbs" | "compat";
  readonly values?: readonly string[];
}

/** Tags and fixed value meanings from the Arm "Addenda to the ABI" build attributes. */
const ARM_TAGS: Readonly<Record<number, ArmTag>> = {
  4: { name: "Tag_CPU_raw_name", type: "ntbs" },
  5: { name: "Tag_CPU_name", type: "ntbs" },
  6: {
    name: "Tag_CPU_arch",
    type: "uleb",
    values: [
      "Pre-v4",
      "Armv4",
      "Armv4T",
      "Armv5T",
      "Armv5TE",
      "Armv5TEJ",
      "Armv6",
      "Armv6KZ",
      "Armv6T2",
      "Armv6K",
      "Armv7",
      "Armv6-M",
      "Armv6S-M",
      "Armv7E-M",
      "Armv8-A",
      "Armv8-R",
      "Armv8-M.baseline",
      "Armv8-M.mainline",
      "Armv8.1-A",
      "Armv8.2-A",
      "Armv8.3-A",
      "Armv8.1-M.mainline",
      "Armv9-A",
    ],
  },
  7: { name: "Tag_CPU_arch_profile", type: "uleb" },
  8: {
    name: "Tag_ARM_ISA_use",
    type: "uleb",
    values: ["not permitted", "permitted"],
  },
  9: {
    name: "Tag_THUMB_ISA_use",
    type: "uleb",
    values: [
      "not permitted",
      "16-bit Thumb",
      "32-bit Thumb (Thumb-2)",
      "Thumb permitted (by architecture)",
    ],
  },
  10: {
    name: "Tag_FP_arch",
    type: "uleb",
    values: [
      "none",
      "VFPv1",
      "VFPv2",
      "VFPv3",
      "VFPv3-D16",
      "VFPv4",
      "VFPv4-D16",
      "Armv8-A FP",
      "Armv8-A FP-D16",
    ],
  },
  11: { name: "Tag_WMMX_arch", type: "uleb" },
  12: {
    name: "Tag_Advanced_SIMD_arch",
    type: "uleb",
    values: [
      "none",
      "Advanced SIMDv1",
      "Advanced SIMDv2 (with FMA)",
      "Armv8-A Advanced SIMD",
      "Armv8.1-A Advanced SIMD",
    ],
  },
  13: { name: "Tag_PCS_config", type: "uleb" },
  14: { name: "Tag_ABI_PCS_R9_use", type: "uleb" },
  15: { name: "Tag_ABI_PCS_RW_data", type: "uleb" },
  16: { name: "Tag_ABI_PCS_RO_data", type: "uleb" },
  17: { name: "Tag_ABI_PCS_GOT_use", type: "uleb" },
  18: { name: "Tag_ABI_PCS_wchar_t", type: "uleb" },
  19: { name: "Tag_ABI_FP_rounding", type: "uleb" },
  20: { name: "Tag_ABI_FP_denormal", type: "uleb" },
  21: { name: "Tag_ABI_FP_exceptions", type: "uleb" },
  22: { name: "Tag_ABI_FP_user_exceptions", type: "uleb" },
  23: { name: "Tag_ABI_FP_number_model", type: "uleb" },
  24: { name: "Tag_ABI_align_needed", type: "uleb" },
  25: { name: "Tag_ABI_align_preserved", type: "uleb" },
  26: { name: "Tag_ABI_enum_size", type: "uleb" },
  27: { name: "Tag_ABI_HardFP_use", type: "uleb" },
  28: {
    name: "Tag_ABI_VFP_args",
    type: "uleb",
    values: [
      "base AAPCS (soft-float argument passing)",
      "VFP registers (hard-float)",
      "toolchain-specific",
      "compatible with both",
    ],
  },
  29: { name: "Tag_ABI_WMMX_args", type: "uleb" },
  30: {
    name: "Tag_ABI_optimization_goals",
    type: "uleb",
    values: [
      "no goal recorded",
      "speed",
      "aggressive speed",
      "size",
      "aggressive size",
      "debugging",
      "best debugging",
    ],
  },
  31: { name: "Tag_ABI_FP_optimization_goals", type: "uleb" },
  32: { name: "Tag_compatibility", type: "compat" },
  34: { name: "Tag_CPU_unaligned_access", type: "uleb" },
  36: { name: "Tag_FP_HP_extension", type: "uleb" },
  38: { name: "Tag_ABI_FP_16bit_format", type: "uleb" },
  42: { name: "Tag_MPextension_use", type: "uleb" },
  44: { name: "Tag_DIV_use", type: "uleb" },
  46: { name: "Tag_DSP_extension", type: "uleb" },
  64: { name: "Tag_nodefaults", type: "uleb" },
  65: { name: "Tag_also_compatible_with", type: "ntbs" },
  66: { name: "Tag_T2EE_use", type: "uleb" },
  67: { name: "Tag_conformance", type: "ntbs" },
  68: { name: "Tag_Virtualization_use", type: "uleb" },
};

const CPU_PROFILES: Readonly<Record<number, string>> = {
  65: "Application",
  82: "Real-time",
  77: "Microcontroller",
  83: "Application or Real-time (classic programmer's model)",
};

/** Bounded reader over one attribute subsection. */
class AttributeCursor {
  constructor(
    readonly bytes: Buffer,
    public at: number,
    readonly end: number,
  ) {}

  uleb(): number {
    const decoded = readLeb128(this.bytes, this.at, this.end, ULEB64);
    if ("failure" in decoded) {
      if (decoded.failure === "truncated")
        throw truncatedInput(
          ATTRIBUTES_FORMAT,
          "ULEB128 value runs past the subsection",
          { offset: decoded.at },
        );
      throw malformedInput(
        ATTRIBUTES_FORMAT,
        "ULEB128 encoding exceeds 64 bits",
        { offset: decoded.at },
      );
    }
    if (decoded.value > BigInt(Number.MAX_SAFE_INTEGER))
      throw unsupportedInput(
        ATTRIBUTES_FORMAT,
        "ULEB128 value is above 2^53 - 1, the largest value decoded exactly",
        { offset: decoded.next - 1 },
      );
    this.at = decoded.next;
    return Number(decoded.value);
  }

  ntbs(): string {
    const localStop = this.bytes.subarray(this.at, this.end).indexOf(0);
    if (localStop === -1)
      throw malformedInput(
        ATTRIBUTES_FORMAT,
        "Attribute string is not terminated inside the subsection",
        { offset: this.at },
      );
    const stop = this.at + localStop;
    const text = this.bytes.toString("latin1", this.at, stop);
    this.at = stop + 1;
    return text;
  }
}

/** Unknown tags at or above 32 follow the ABI parity rule; below 32 they cannot be skipped. */
const tagType = (tag: number): ArmTag["type"] => {
  const known = ARM_TAGS[tag];
  if (known !== undefined) return known.type;
  if (tag < 32)
    throw unsupportedInput(
      ATTRIBUTES_FORMAT,
      `Unknown attribute tag ${String(tag)} below 32 has no defined value type`,
    );
  return tag % 2 === 0 ? "uleb" : "ntbs";
};

const attributeValue = (
  cursor: AttributeCursor,
  tag: number,
): { value: string; meaning: string | null } => {
  const type = tagType(tag);
  if (type === "ntbs") return { value: cursor.ntbs(), meaning: null };
  if (type === "compat") {
    const flag = cursor.uleb();
    return { value: `${String(flag)} ${cursor.ntbs()}`, meaning: null };
  }
  const number = cursor.uleb();
  if (tag === 7)
    return {
      value: String(number),
      meaning: CPU_PROFILES[number] ?? null,
    };
  return {
    value: String(number),
    meaning: ARM_TAGS[tag]?.values?.[number] ?? null,
  };
};

const readFileAttributes = (
  bytes: Buffer,
  start: number,
  end: number,
  sink: ProvenanceFindingSink,
): void => {
  const cursor = new AttributeCursor(bytes, start, end);
  while (cursor.at < end) {
    const at = cursor.at;
    const tag = cursor.uleb();
    const { value, meaning } = attributeValue(cursor, tag);
    sink.add({
      kind: "target_attribute",
      source: "arm_attributes",
      name: ARM_TAGS[tag]?.name ?? `Tag_${String(tag)}`,
      version: null,
      value,
      meaning,
      confidence: "observed",
      basis: ".ARM.attributes aeabi file-scope attribute",
      location: { offset: at, bytes: Math.max(1, cursor.at - at) },
    });
  }
};

/** Walk the scopes of one "aeabi" vendor subsection; returns whether a file scope was read. */
interface AttributeContext {
  readonly bytes: Buffer;
  readonly u32: (at: number) => number;
  readonly sink: ProvenanceFindingSink;
}

const readAeabiSubsection = (
  { bytes, u32, sink }: AttributeContext,
  start: number,
  end: number,
): boolean => {
  let readFileScope = false;
  let inner = start;
  while (inner < end) {
    const scope = new AttributeCursor(bytes, inner, end);
    const tag = scope.uleb();
    if (scope.at + 4 > end)
      throw truncatedInput(
        ATTRIBUTES_FORMAT,
        "Attribute scope header is truncated",
        {
          offset: scope.at,
        },
      );
    const size = u32(scope.at);
    const scopeEnd = inner + size;
    if (size < 5 || scopeEnd > end)
      throw malformedInput(
        ATTRIBUTES_FORMAT,
        `Attribute scope at file offset ${String(inner)} declares size ${String(size)} past the subsection`,
      );
    if (tag === 1) {
      readFileAttributes(bytes, scope.at + 4, scopeEnd, sink);
      readFileScope = true;
    }
    inner = scopeEnd;
  }
  return readFileScope;
};

/** Decoded file-scope build attributes of a 32-bit Arm ELF image. */
const readArmAttributesSection = (
  bytes: Buffer,
  container: BinaryContainer,
  section: ElfSection,
  sink: ProvenanceFindingSink,
  decoded: Set<string>,
): ProvenanceStatus => {
  const unreadable = unreadableSection(
    section,
    ".ARM.attributes",
    bytes.length,
  );
  if (unreadable !== null)
    return provenanceStatus(
      "arm_attributes",
      unreadable.status,
      unreadable.note,
    );
  const end = section.offset + section.size;
  const key = section.offset + ":" + end;
  if (decoded.has(key)) return provenanceStatus("arm_attributes", "read");
  decoded.add(key);
  const reader = new BinaryReader(
    bytes,
    container.byte_order === "little",
    ATTRIBUTES_FORMAT,
  );
  const u32 = (at: number) => reader.u32(at);
  if (bytes[section.offset] !== 0x41)
    return provenanceStatus(
      "arm_attributes",
      "malformed",
      "The section does not start with format version 'A'.",
    );
  let at = section.offset + 1;
  let readAny = false;
  try {
    while (at + 4 <= end) {
      const length = u32(at);
      if (length < 5 || at + length > end)
        throw malformedInput(
          ATTRIBUTES_FORMAT,
          `Subsection at file offset ${String(at)} declares length ${String(length)} past the section`,
        );
      const vendor = new AttributeCursor(bytes, at + 4, at + length);
      if (vendor.ntbs() === "aeabi")
        readAny =
          readAeabiSubsection({ bytes, u32, sink }, vendor.at, at + length) ||
          readAny;
      at += length;
    }
    if (at !== end)
      throw truncatedInput(
        ATTRIBUTES_FORMAT,
        `${String(end - at)} trailing bytes at file offset ${String(at)} cannot hold a subsection header`,
        { offset: at },
      );
  } catch (cause: unknown) {
    return provenanceStatus("arm_attributes", "malformed", errorMessage(cause));
  }
  return readAny
    ? provenanceStatus("arm_attributes", "read")
    : provenanceStatus(
        "arm_attributes",
        "read",
        "No aeabi file-scope attributes are present.",
      );
};

export const readArmAttributes = (
  bytes: Buffer,
  container: BinaryContainer,
  sink: ProvenanceFindingSink,
): ProvenanceStatus => {
  if (container.format !== "elf" || container.elf.machine !== EM_ARM)
    return provenanceStatus("arm_attributes", "not_applicable");
  const sections = elfSections(
    container,
    (section) =>
      section.type === SHT_ARM_ATTRIBUTES || section.name === ".ARM.attributes",
  );
  const decoded = new Set<string>();
  return sections.length === 0
    ? missingSection(container, "arm_attributes", ".ARM.attributes")
    : sectionStatus(
        "arm_attributes",
        sections.map((section) =>
          readArmAttributesSection(bytes, container, section, sink, decoded),
        ),
      );
};
