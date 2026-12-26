import { z } from "zod";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { coverageStatusSchema } from "../coverage.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { BINARY_ARCHITECTURES, VECTOR_TABLE_ALIGNMENT } from "../rawBinary.js";

const uint = z.number().int().min(0).max(0xffffffff);
const hexAddress = z.string().regex(/^0x[0-9a-f]+$/u);

export const MIN_FIRMWARE_ARCH_FILE_BYTES = 16;
export const DEFAULT_FIRMWARE_ARCH_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_FIRMWARE_ARCH_FILE_BYTES = 256 * 1024 * 1024;

export const MIN_FIRMWARE_ARCH_SCAN_BYTES = 64;
export const DEFAULT_FIRMWARE_ARCH_SCAN_BYTES = 4 * 1024 * 1024;
export const MAX_FIRMWARE_ARCH_SCAN_BYTES = 64 * 1024 * 1024;

export const MIN_FIRMWARE_ARCH_POINTER_COMPARISONS = 1;
export const DEFAULT_FIRMWARE_ARCH_POINTER_COMPARISONS = 2 ** 28;
export const MAX_FIRMWARE_ARCH_POINTER_COMPARISONS = 2 ** 36;

export const FIRMWARE_ARCH_CANDIDATE_BUDGETS = {
  max_file_bytes: {
    minimum: MIN_FIRMWARE_ARCH_FILE_BYTES,
    maximum: MAX_FIRMWARE_ARCH_FILE_BYTES,
    default_value: DEFAULT_FIRMWARE_ARCH_FILE_BYTES,
  },
  max_scan_bytes: {
    minimum: MIN_FIRMWARE_ARCH_SCAN_BYTES,
    maximum: MAX_FIRMWARE_ARCH_SCAN_BYTES,
    default_value: DEFAULT_FIRMWARE_ARCH_SCAN_BYTES,
  },
} as const;

export const firmwareArchBudgetLimit = (
  parameter: keyof typeof FIRMWARE_ARCH_CANDIDATE_BUDGETS,
  effectiveValue: number,
  requiredValue?: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter,
  effective_value: effectiveValue,
  ...(requiredValue === undefined ? {} : { required_value: requiredValue }),
  unit: "bytes",
  ...FIRMWARE_ARCH_CANDIDATE_BUDGETS[parameter],
  applies_at: "next_call",
});

export const FIRMWARE_DETECTOR_IDS = [
  "uimage-header",
  "esp-image-header",
  "embedded-elf-census",
  "cortex-m-vector-table",
  "instruction-signature-census",
  "elf-dynamic-table",
] as const;

export const FIRMWARE_CPU_FAMILIES = [
  "x86",
  "x86_64",
  "arm",
  "arm64",
  "mips",
  "mips64",
  "powerpc",
  "riscv",
  "xtensa",
  "m68k",
  "6502",
  "sh",
  "sparc",
  "sparc64",
  "microblaze",
  "nios2",
  "arc",
  "avr32",
  "hexagon",
  "other",
] as const;
export type FirmwareCpuFamily = (typeof FIRMWARE_CPU_FAMILIES)[number];

export const FIRMWARE_WORD_SIZES = [8, 16, 32, 64, "unknown"] as const;
export type FirmwareWordSize = (typeof FIRMWARE_WORD_SIZES)[number];

export const FIRMWARE_BYTE_ORDERS = ["little", "big", "unknown"] as const;
export type FirmwareByteOrder = (typeof FIRMWARE_BYTE_ORDERS)[number];

export const FIRMWARE_CANDIDATE_CONFIDENCES = [
  "observed",
  "derived",
  "inferred",
] as const;

export const inspectFirmwareArchitectureCandidatesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute local path to a headerless firmware blob, flash dump, or container image.",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(MIN_FIRMWARE_ARCH_FILE_BYTES)
    .max(MAX_FIRMWARE_ARCH_FILE_BYTES)
    .default(DEFAULT_FIRMWARE_ARCH_FILE_BYTES)
    .describe("Whole-file admission ceiling in bytes (default 64 MiB)."),
  max_scan_bytes: z
    .number()
    .int()
    .min(MIN_FIRMWARE_ARCH_SCAN_BYTES)
    .max(MAX_FIRMWARE_ARCH_SCAN_BYTES)
    .default(DEFAULT_FIRMWARE_ARCH_SCAN_BYTES)
    .describe(
      "Contiguous prefix bytes examined by embedded header and opcode detectors (default 4 MiB).",
    ),
  max_pointer_comparisons: z
    .number()
    .int()
    .min(MIN_FIRMWARE_ARCH_POINTER_COMPARISONS)
    .max(MAX_FIRMWARE_ARCH_POINTER_COMPARISONS)
    .default(DEFAULT_FIRMWARE_ARCH_POINTER_COMPARISONS)
    .describe(
      "Work allowed for checking Cortex-M load addresses: possible code pointers compared with function starts (default 268435456).",
    ),
});
export type InspectFirmwareArchitectureCandidatesInput = z.infer<
  typeof inspectFirmwareArchitectureCandidatesInputSchema
>;

export const fileOffsetRangeSchema = z.strictObject({
  start: uint,
  end: uint,
});
export type FileOffsetRange = z.infer<typeof fileOffsetRangeSchema>;

const wordSizeSchema = z.union([
  z.literal(8),
  z.literal(16),
  z.literal(32),
  z.literal(64),
  z.literal("unknown"),
]);

export const rawBinarySuggestionSchema = z.strictObject({
  admitted_today: z.boolean(),
  open_binary_arguments: z
    .strictObject({
      format: z.literal("raw-binary"),
      architecture: z.enum(BINARY_ARCHITECTURES),
      architecture_variant_required: z.boolean().optional(),
      base_address: hexAddress.optional(),
      vector_table_address: hexAddress.optional(),
      entry_point_required: z.boolean(),
    })
    .nullable(),
  rizin_decoder_hint: z
    .strictObject({
      asm_arch: z.string().min(1),
      asm_bits: z.union([z.literal(16), z.literal(32), z.literal(64)]),
    })
    .nullable(),
  note: z.string(),
});
export type RawBinarySuggestion = z.infer<typeof rawBinarySuggestionSchema>;

export const cortexMLoadBaseCandidateSchema = z.strictObject({
  table_file_offset: uint,
  base_address: hexAddress,
  vector_table_address: hexAddress,
  initial_sp: hexAddress,
  reset_vector: hexAddress,
  reset_code_address: hexAddress,
  valid_exception_vectors: z.number().int().min(1),
  basis: z.enum([
    "function-pointers",
    "standard-flash-window",
    "page-aligned-minimum-handler",
  ]),
  function_pointers: z
    .strictObject({
      examined: uint,
      at_function_start: uint,
      best_other_base: uint,
    })
    .nullable()
    .describe(
      "Counts from the examined bytes: distinct words that could point to code in this memory region, how many land on a function start at base_address, and the most that do at any other base; null when the pointers and the table's own handlers do not agree on one base",
    ),
});
export type CortexMLoadBaseCandidate = z.infer<
  typeof cortexMLoadBaseCandidateSchema
>;

export const firmwareArchitectureCandidateSchema = z.strictObject({
  rank: z.number().int().min(1),
  cpu_family: z.enum(FIRMWARE_CPU_FAMILIES),
  isa_mode: z.enum(["arm", "thumb", "standard", "unknown"]).optional(),
  word_size: wordSizeSchema,
  byte_order: z.enum(FIRMWARE_BYTE_ORDERS),
  detector: z.enum(FIRMWARE_DETECTOR_IDS),
  confidence: z.enum(FIRMWARE_CANDIDATE_CONFIDENCES),
  rationale: z.string(),
  locations: z.array(fileOffsetRangeSchema),
  omitted_locations: z.number().int().min(0),
  load_base_candidates: z.array(cortexMLoadBaseCandidateSchema).optional(),
  raw_binary_support: rawBinarySuggestionSchema,
});
export type FirmwareArchitectureCandidate = z.infer<
  typeof firmwareArchitectureCandidateSchema
>;

export const uimageCandidateObservationSchema = z.strictObject({
  file_offset: uint,
  header_end: uint,
  raw_ih_arch: z.number().int().min(0).max(255),
  ih_arch_name: z.string(),
  raw_ih_comp: z.number().int().min(0).max(255),
  ih_comp_name: z.string(),
  ih_type_name: z.string(),
  load_address: hexAddress,
  entry_point: hexAddress,
  payload_size: uint,
  image_name: z.string().nullable(),
  payload_mapping_note: z.string(),
});
export type UImageCandidateObservation = z.infer<
  typeof uimageCandidateObservationSchema
>;

export const mipsElfDeclarationsSchema = z.strictObject({
  arch_bits: z.union([z.literal(32), z.literal(64), z.literal("unknown")]),
  abi: z.enum([
    "o32",
    "n32",
    "o64",
    "eabi32",
    "eabi64",
    "unspecified",
    "unknown",
  ]),
  isa_encoding: z.enum(["standard", "mips16", "micromips", "unknown"]),
  mode_32bit: z.boolean(),
  raw_arch_abi_flags: hexAddress,
});
export type MipsElfDeclarations = z.infer<typeof mipsElfDeclarationsSchema>;

export const elfMachineTallySchema = z.strictObject({
  machine: z.number().int().min(0).max(0xffff),
  cpu_family: z.enum(FIRMWARE_CPU_FAMILIES),
  elf_class: z.union([z.literal(32), z.literal(64)]),
  byte_order: z.enum(["little", "big"]),
  mips_declarations: mipsElfDeclarationsSchema.nullable(),
  count: z.number().int().min(1),
  sample_locations: z.array(fileOffsetRangeSchema),
  omitted_locations: z.number().int().min(0),
});
export type ElfMachineTally = z.infer<typeof elfMachineTallySchema>;

export const instructionSignatureHitSchema = z.strictObject({
  id: z.string().min(1),
  mnemonic: z.string().min(1),
  alignment: z.union([z.literal(1), z.literal(2), z.literal(4)]),
  hits: z.number().int().min(0),
});

export const instructionCensusProfileSchema = z.strictObject({
  profile_id: z.string().min(1),
  cpu_family: z.enum(FIRMWARE_CPU_FAMILIES),
  isa_mode: z.enum(["arm", "thumb", "standard"]),
  word_size: z.union([z.literal(32), z.literal(64), z.literal("unknown")]),
  byte_order: z.enum(["little", "big"]),
  alignment: z.union([z.literal(1), z.literal(2), z.literal(4)]),
  total_hits: z.number().int().min(0),
  distinct_signatures_matched: z.number().int().min(0),
  density_per_kib: z.number().min(0),
  meets_threshold: z.boolean(),
  signatures: z.array(instructionSignatureHitSchema),
});
export type InstructionCensusProfile = z.infer<
  typeof instructionCensusProfileSchema
>;

const signedHexValue = z.string().regex(/^-?0x[0-9a-f]+$/u);

export const elfDynamicSymbolSchema = z.strictObject({
  name: z.string(),
  name_cut: z
    .literal(true)
    .optional()
    .describe(
      "Present when the name is longer than 1024 characters and was cut.",
    ),
  address: hexAddress,
  size: hexAddress,
  type: z.string(),
  binding: z.string(),
  section_index: z.number().int().min(0).max(0xffff),
  location: z
    .enum([
      "in-file",
      "past-end",
      "before-start",
      "undefined",
      "absolute",
      "tls",
    ])
    .describe(
      "Where the symbol address falls under this load base: inside the file, past its end (such as .bss), before its start, undefined (section index 0), absolute, or tls (a thread-local storage offset, not an address).",
    ),
  file_offset: uint.nullable(),
});
export type ElfDynamicSymbol = z.infer<typeof elfDynamicSymbolSchema>;

export const elfDynamicRelocationSchema = z.strictObject({
  table: z.enum(["rela", "rel", "jmprel"]),
  address: hexAddress,
  type: z.number().int().min(0),
  symbol: z.string().nullable(),
  symbol_index: z.number().int().min(0),
  addend: signedHexValue.nullable(),
  location: z.enum(["in-file", "past-end", "before-start"]),
});
export type ElfDynamicRelocation = z.infer<typeof elfDynamicRelocationSchema>;

export const elfDynamicLoadBaseCandidateSchema = z.strictObject({
  base_address: hexAddress.describe(
    "Address of file offset 0 under which the symbol and string tables decode; a file offset is an address minus this base.",
  ),
  dynamic_address: hexAddress,
  checks: z.array(
    z.strictObject({
      check: z.enum([
        "symbol-names-resolve",
        "pointers-in-file",
        "dynamic-address-referenced",
        "dynamic-symbol",
        "relocations-not-before-start",
      ]),
      passed: z.boolean(),
      detail: z.string(),
    }),
  ),
  symbols: z.strictObject({
    total: z.number().int().min(0),
    omitted: z.number().int().min(0),
    items: z.array(elfDynamicSymbolSchema),
  }),
  relocations: z.strictObject({
    total: z.number().int().min(0),
    omitted: z.number().int().min(0),
    unread_tables: z
      .array(z.string())
      .describe(
        "Relocation tables the dynamic table names that were not read, or read only in part, each with the reason: no size entry, no usable DT_PLTREL, an unexpected entry size, outside the file, or trailing bytes that are not a whole record.",
      ),
    items: z.array(elfDynamicRelocationSchema),
  }),
});
export type ElfDynamicLoadBaseCandidate = z.infer<
  typeof elfDynamicLoadBaseCandidateSchema
>;

export const elfDynamicTableSchema = z.strictObject({
  file_offset: uint,
  end: uint,
  elf_class: z.union([z.literal(32), z.literal(64)]),
  byte_order: z.enum(["little", "big"]),
  entries: z.array(z.strictObject({ tag: z.string(), value: hexAddress })),
  load_base_candidates: z.array(elfDynamicLoadBaseCandidateSchema),
  omitted_load_base_candidates: z
    .number()
    .int()
    .min(0)
    .nullable()
    .describe(
      "Number of decoded candidates omitted, or null when further plausible placements were not examined",
    ),
});
export type ElfDynamicTable = z.infer<typeof elfDynamicTableSchema>;

export const detectorRunSummarySchema = z.strictObject({
  detector: z.enum(FIRMWARE_DETECTOR_IDS),
  examined_bytes: uint,
  status: z.enum([
    "matched",
    "no_match",
    "mixed",
    "skipped_empty",
    "cancelled",
  ]),
  detail: z.string(),
});
export type DetectorRunSummary = z.infer<typeof detectorRunSummarySchema>;

export const firmwareArchitectureCandidatesSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  status: z.enum(["candidates_found", "unknown"]),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    examined_bytes: uint,
    total_bytes: uint,
  }),
  detectors: z.array(detectorRunSummarySchema),
  candidates: z.array(firmwareArchitectureCandidateSchema),
  uimage_headers: z.strictObject({
    total: z.number().int().min(0),
    omitted: z.number().int().min(0),
    items: z.array(uimageCandidateObservationSchema),
  }),
  elf_census: z.strictObject({
    total_valid_headers: z.number().int().min(0),
    distinct_buckets: z.number().int().min(0),
    omitted_tallies: z.number().int().min(0),
    consensus: z.enum(["absent", "unanimous", "majority", "mixed"]),
    tallies: z.array(elfMachineTallySchema),
  }),
  instruction_census: z.strictObject({
    examined_bytes: uint,
    leader_profile_id: z.string().nullable(),
    runner_up_profile_id: z.string().nullable(),
    margin_hits: z.number().int().min(0).nullable(),
    profiles: z.array(instructionCensusProfileSchema),
  }),
  elf_dynamic_tables: z.strictObject({
    total: z.number().int().min(0),
    omitted: z.number().int().min(0),
    items: z.array(elfDynamicTableSchema),
  }),
  limitations: z.array(z.string()),
});
export type FirmwareArchitectureCandidates = z.infer<
  typeof firmwareArchitectureCandidatesSchema
>;

const RIZIN_ARCH_BY_FAMILY: Partial<Record<FirmwareCpuFamily, string>> = {
  x86: "x86",
  x86_64: "x86",
  arm: "arm",
  arm64: "arm",
  mips: "mips",
  mips64: "mips",
  powerpc: "ppc",
  riscv: "riscv",
  xtensa: "xtensa",
  m68k: "m68k",
  "6502": "6502",
  sh: "sh",
};

type LeAdmittedFamily = "x86" | "x86_64" | "arm" | "arm64" | "6502";
const LE_ADMITTED_FAMILIES: ReadonlySet<string> = new Set<LeAdmittedFamily>([
  "x86",
  "x86_64",
  "arm",
  "arm64",
  "6502",
]);
const isLeAdmittedFamily = (
  family: FirmwareCpuFamily,
): family is LeAdmittedFamily => LE_ADMITTED_FAMILIES.has(family);

export const cortexMBaseRationale = ({
  base_address,
  function_pointers,
}: CortexMLoadBaseCandidate): string =>
  function_pointers === null
    ? `${base_address} is the first common address that fits, and the image's own function pointers do not confirm it`
    : `base ${base_address} places ${String(function_pointers.at_function_start)} of ${String(function_pointers.examined)} possible code pointers on a function start, against ${String(function_pointers.best_other_base)} at the best other base, and Reset and at least 80% of the table's handlers land on code there`;

const isVectorTableAligned = (candidate: CortexMLoadBaseCandidate): boolean =>
  BigInt(candidate.vector_table_address) % VECTOR_TABLE_ALIGNMENT === 0n;

const cortexMOpenNote = (candidate: CortexMLoadBaseCandidate): string => {
  const variant =
    "The vector table does not identify the ARM M profile; choose architecture_variant explicitly ('armv6-m', 'armv7-m', 'armv7e-m', 'armv8-m.base', 'armv8-m.main', or 'armv8.1-m.main') alongside base_address when calling open_binary.";
  const entry = isVectorTableAligned(candidate)
    ? "Omit entry_point to derive Reset from the vector table."
    : `Set entry_point to ${candidate.reset_code_address} (Reset), because the table at ${candidate.vector_table_address} is not ${String(VECTOR_TABLE_ALIGNMENT)}-byte aligned.`;
  const confirm =
    candidate.function_pointers === null
      ? " base_address is a guess. Firmware that starts after a bootloader loads higher, so check the address in the device or build information first."
      : "";
  return `${variant} ${entry}${confirm}`;
};

const buildThumbRawBinarySuggestion = (
  byteOrder: FirmwareByteOrder,
  topBaseCandidate?: CortexMLoadBaseCandidate | "several",
): RawBinarySuggestion => {
  if (byteOrder === "little" && topBaseCandidate === "several")
    return {
      admitted_today: false,
      open_binary_arguments: null,
      rizin_decoder_hint: { asm_arch: "arm", asm_bits: 16 },
      note: "The file holds several vector tables, for example a bootloader and an application. File order does not say which one to open. Pick a row of load_base_candidates and ask which program is meant if it is unclear. A row whose function_pointers is null holds only a guess, so confirm its address first. Then call open_binary with format raw-binary, architecture arm, an architecture_variant, and the base_address and vector_table_address of that row. Omit entry_point when vector_table_address is 128-byte aligned. Otherwise omit vector_table_address and set entry_point to the row's reset_code_address.",
    };
  if (
    byteOrder === "little" &&
    topBaseCandidate !== undefined &&
    topBaseCandidate !== "several"
  ) {
    const base = topBaseCandidate.base_address;
    const vtor = topBaseCandidate.vector_table_address;
    const aligned = isVectorTableAligned(topBaseCandidate);
    return {
      admitted_today: true,
      open_binary_arguments: {
        format: "raw-binary",
        architecture: "arm",
        architecture_variant_required: true,
        base_address: base,
        ...(aligned && vtor !== base ? { vector_table_address: vtor } : {}),
        entry_point_required: !aligned,
      },
      rizin_decoder_hint: { asm_arch: "arm", asm_bits: 16 },
      note: cortexMOpenNote(topBaseCandidate),
    };
  }
  return {
    admitted_today: false,
    open_binary_arguments: null,
    rizin_decoder_hint: { asm_arch: "arm", asm_bits: 16 },
    note:
      byteOrder === "big"
        ? "Big-endian ARM is not admitted by raw-binary."
        : "Thumb opcodes alone do not establish an ARM M-profile, base_address, or vector table; open_binary admits Thumb raw-binary images only when the caller supplies an M-profile architecture_variant, base_address, and an even entry_point (or a verified vector table).",
  };
};

const SIXTY_FOUR_BIT_FAMILIES: ReadonlySet<FirmwareCpuFamily> = new Set([
  "x86_64",
  "arm64",
  "mips64",
  "sparc64",
]);

export const elfCpuDecoderWordSize = (
  cpuFamily: FirmwareCpuFamily,
  elfClass: 32 | 64,
  mipsDeclarations?: MipsElfDeclarations | null,
): 32 | 64 | "unknown" => {
  if (SIXTY_FOUR_BIT_FAMILIES.has(cpuFamily)) return 64;
  if (cpuFamily === "mips") {
    if (mipsDeclarations === undefined || mipsDeclarations === null) {
      return "unknown";
    }
    const { arch_bits, abi, mode_32bit } = mipsDeclarations;
    if (arch_bits === "unknown" || abi === "unknown" || mode_32bit) {
      return "unknown";
    }
    if (elfClass === 64) {
      if (abi === "o32" || abi === "n32" || abi === "eabi32") return "unknown";
      return arch_bits === 64 ? 64 : "unknown";
    }
    if (
      arch_bits === 32 &&
      (abi === "o32" || abi === "eabi32" || abi === "unspecified")
    ) {
      return 32;
    }
    if (
      arch_bits === 64 &&
      (abi === "n32" || abi === "o64" || abi === "eabi64")
    ) {
      return 64;
    }
    return "unknown";
  }
  return elfClass;
};

const computeRizinHint = (
  cpuFamily: FirmwareCpuFamily,
  wordSize: FirmwareWordSize,
): RawBinarySuggestion["rizin_decoder_hint"] => {
  const arch = RIZIN_ARCH_BY_FAMILY[cpuFamily];
  if (arch === undefined) return null;
  if (cpuFamily === "6502") return { asm_arch: arch, asm_bits: 16 };
  if (SIXTY_FOUR_BIT_FAMILIES.has(cpuFamily)) {
    return { asm_arch: arch, asm_bits: 64 };
  }
  if (wordSize === 16 || wordSize === 32 || wordSize === 64) {
    return { asm_arch: arch, asm_bits: wordSize };
  }
  return null;
};

export const buildRawBinarySuggestion = (options: {
  readonly cpuFamily: FirmwareCpuFamily;
  readonly byteOrder: FirmwareByteOrder;
  readonly wordSize: FirmwareWordSize;
  readonly isaMode?: "arm" | "thumb" | "standard" | "unknown";
  readonly topBaseCandidate?: CortexMLoadBaseCandidate | "several";
}): RawBinarySuggestion => {
  const { cpuFamily, byteOrder, wordSize, isaMode, topBaseCandidate } = options;
  if (cpuFamily === "arm") {
    if (isaMode === "thumb") {
      return buildThumbRawBinarySuggestion(byteOrder, topBaseCandidate);
    }
    if (isaMode !== "arm") {
      return {
        admitted_today: false,
        open_binary_arguments: null,
        rizin_decoder_hint: null,
        note:
          byteOrder === "big"
            ? "Big-endian ARM is not admitted by raw-binary."
            : "Container headers for 32-bit ARM do not distinguish 32-bit ARM-state from 16-bit Thumb-state code; inspect ELF entry-point Thumb bits, a Cortex-M vector table, or instruction signatures before selecting ARM-state vs. M-profile Thumb raw-binary options or Rizin asm.bits (16 vs. 32).",
      };
    }
  }
  const rizinHint =
    isaMode === "unknown" ? null : computeRizinHint(cpuFamily, wordSize);

  if (isLeAdmittedFamily(cpuFamily) && byteOrder !== "big") {
    const isLittle = byteOrder === "little";
    return {
      admitted_today: isLittle,
      open_binary_arguments: isLittle
        ? {
            format: "raw-binary",
            architecture: cpuFamily,
            entry_point_required: true,
          }
        : null,
      rizin_decoder_hint: rizinHint,
      note: isLittle
        ? `open_binary admits raw-binary ${cpuFamily} (little-endian) when caller supplies entry_point.`
        : `open_binary admits little-endian ${cpuFamily} only; byte order is currently unknown and must be confirmed before opening as raw-binary.`,
    };
  }

  if (cpuFamily === "riscv" && byteOrder !== "big") {
    const isRiscv32 = byteOrder === "little" && wordSize === 32;
    return {
      admitted_today: isRiscv32,
      open_binary_arguments: isRiscv32
        ? {
            format: "raw-binary",
            architecture: "riscv32",
            entry_point_required: true,
          }
        : null,
      rizin_decoder_hint: rizinHint,
      note: isRiscv32
        ? "open_binary admits raw-binary riscv32 when the file starts with code and the caller supplies an even entry_point. Extract the code from a container first."
        : wordSize === 64
          ? "open_binary admits 32-bit RISC-V only, as raw-binary riscv32. 64-bit RISC-V is not admitted."
          : "open_binary admits little-endian 32-bit RISC-V only, as raw-binary riscv32; confirm the word size and byte order before opening.",
    };
  }

  if (cpuFamily === "m68k" && byteOrder !== "little") {
    const isBig = byteOrder === "big";
    return {
      admitted_today: isBig,
      open_binary_arguments: isBig
        ? {
            format: "raw-binary",
            architecture: "m68k",
            entry_point_required: true,
          }
        : null,
      rizin_decoder_hint: rizinHint,
      note: isBig
        ? "open_binary admits big-endian raw-binary m68k when caller supplies an even entry_point."
        : "open_binary admits big-endian m68k only; confirm byte order and an even entry_point.",
    };
  }

  return {
    admitted_today: false,
    open_binary_arguments: null,
    rizin_decoder_hint: rizinHint,
    note: `open_binary format=raw-binary does not currently admit headerless ${cpuFamily}${byteOrder === "big" ? " (big-endian)" : ""} blobs; extract an ELF if present or use execute_rizin_command with explicit decoder flags.`,
  };
};
