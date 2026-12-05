import { z } from "zod";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

/** Architectures whose MMIO pointers come from PC-relative literal-pool loads. */
export const FIRMWARE_LITERAL_POOL_ARCHITECTURES = [
  "arm-thumb",
  "arm-a32",
  "xtensa",
] as const;

/** Architectures whose MMIO addresses are synthesized from split high/low immediates. */
export const FIRMWARE_SPLIT_IMMEDIATE_ARCHITECTURES = [
  "riscv32",
  "riscv64",
  "mips32le",
  "mips32be",
  "ppc32be",
  "arm64",
] as const;

export const firmwareMmioArchitectureSchema = z.enum([
  ...FIRMWARE_LITERAL_POOL_ARCHITECTURES,
  ...FIRMWARE_SPLIT_IMMEDIATE_ARCHITECTURES,
]);
export type FirmwareMmioArchitecture = z.infer<
  typeof firmwareMmioArchitectureSchema
>;
export type FirmwareLiteralPoolArchitecture =
  (typeof FIRMWARE_LITERAL_POOL_ARCHITECTURES)[number];
export type FirmwareSplitImmediateArchitecture =
  (typeof FIRMWARE_SPLIT_IMMEDIATE_ARCHITECTURES)[number];

export const isLiteralPoolArchitecture = (
  architecture: FirmwareMmioArchitecture,
): architecture is FirmwareLiteralPoolArchitecture =>
  (FIRMWARE_LITERAL_POOL_ARCHITECTURES as readonly string[]).includes(
    architecture,
  );

export const formatHexAddress = (value: bigint | number): string =>
  `0x${(typeof value === "number" ? value >>> 0 : value).toString(16)}`;

export const stripSvdLeadingZeros = (digits: string): string => {
  let idx = 0;
  while (idx < digits.length - 1 && digits.charCodeAt(idx) === 0x30) {
    idx += 1;
  }
  return digits.slice(idx);
};

export const MAX_MMIO_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MMIO_FILE_BYTES = 32 * 1024 * 1024;
/**
 * Scan and representation defaults cover a whole MCU application image in
 * one call; max_representation_bytes bounds the report the scan builds, and
 * retained summary delivery bounds what reaches the agent.
 */
const MAX_MMIO_SCAN_BYTES = 16 * 1024 * 1024;
export const MAX_MMIO_REPRESENTATION_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MMIO_REPRESENTATION_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MMIO_WINDOW_INSTRUCTIONS = 16;
const MAX_MMIO_WINDOW_INSTRUCTIONS = 64;
const MAX_SVD_XML_CHARS = 16 * 1024 * 1024;
export const DEFAULT_SVD_XML_NODES = 200_000;
export const MAX_SVD_XML_NODES = 1_000_000;
export const DEFAULT_SVD_EXPANDED_CHARS = 1 * 1024 * 1024;
const MAX_SVD_EXPANDED_CHARS = 8 * 1024 * 1024;

/** Per-call resource budgets for `inspect_firmware_mmio`. */
export const FIRMWARE_MMIO_BUDGETS = {
  max_scan_bytes: {
    minimum: 4,
    maximum: MAX_MMIO_SCAN_BYTES,
    default_value: MAX_MMIO_SCAN_BYTES,
    unit: "bytes",
  },
  max_window_instructions: {
    minimum: 1,
    maximum: MAX_MMIO_WINDOW_INSTRUCTIONS,
    default_value: DEFAULT_MMIO_WINDOW_INSTRUCTIONS,
    unit: "count",
  },
  max_representation_bytes: {
    minimum: 4096,
    maximum: MAX_MMIO_REPRESENTATION_BYTES,
    default_value: DEFAULT_MMIO_REPRESENTATION_BYTES,
    unit: "bytes",
  },
  max_file_bytes: {
    minimum: 4,
    maximum: MAX_MMIO_FILE_BYTES,
    default_value: DEFAULT_MMIO_FILE_BYTES,
    unit: "bytes",
  },
  max_svd_xml_nodes: {
    minimum: 1,
    maximum: MAX_SVD_XML_NODES,
    default_value: DEFAULT_SVD_XML_NODES,
    unit: "count",
  },
  max_svd_expanded_chars: {
    minimum: 64,
    maximum: MAX_SVD_EXPANDED_CHARS,
    default_value: DEFAULT_SVD_EXPANDED_CHARS,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;

export type FirmwareMmioBudgetParameter = keyof typeof FIRMWARE_MMIO_BUDGETS;

export const firmwareMmioBudgetLimit: (
  parameter: FirmwareMmioBudgetParameter,
  effectiveValue: number,
) => AnalysisParameterLimit = parameterBudgetLimitFor(FIRMWARE_MMIO_BUDGETS);

export const inspectFirmwareMmioInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Local firmware binary or flash image path to disassemble without executing it.",
  ),
  architecture: firmwareMmioArchitectureSchema.describe(
    "Instruction set. Literal-pool loads: arm-thumb (Thumb LDR/LDR.W), arm-a32 (A32 LDR), xtensa (L32R). Split high/low immediates: riscv32/riscv64 (LUI/AUIPC), mips32le/mips32be (LUI), ppc32be (LIS), arm64 (ADRP, MOVZ/MOVN/MOVK, LDR literal).",
  ),
  base_address: z
    .string()
    .regex(
      /^0x[0-9a-fA-F]{1,16}$/u,
      "base_address must be a hex load address such as 0x08000000 or 0xbfc00000",
    )
    .describe(
      "Hex load address of file offset 0; 32-bit except riscv64 and arm64.",
    ),
  scan_offset: z
    .number()
    .int()
    .min(0)
    .max(MAX_MMIO_FILE_BYTES)
    .default(0)
    .describe(
      "File offset where linear disassembly starts, aligned to the instruction size (2 bytes for arm-thumb and RISC-V, 4 bytes for arm-a32, MIPS, PowerPC and arm64).",
    ),
  max_scan_bytes: parameterBudgetSchema(
    FIRMWARE_MMIO_BUDGETS.max_scan_bytes,
  ).describe("Maximum instruction bytes scanned from scan_offset."),
  max_window_instructions: parameterBudgetSchema(
    FIRMWARE_MMIO_BUDGETS.max_window_instructions,
  ).describe(
    "Split-immediate architectures: forward instructions tracked after a high-immediate producer.",
  ),
  mmio_only: z
    .boolean()
    .default(true)
    .describe(
      "When true (default), return only accesses classified as MMIO or matched by svd_xml; false also returns RAM, flash and unclassified addresses.",
    ),
  svd_xml: z
    .string()
    .min(1)
    .max(MAX_SVD_XML_CHARS)
    .optional()
    .describe(
      "Optional CMSIS-SVD XML text that names peripherals and registers at accessed addresses.",
    ),
  max_svd_xml_nodes: parameterBudgetSchema(
    FIRMWARE_MMIO_BUDGETS.max_svd_xml_nodes,
  ).describe(
    "Maximum XML nodes, and expanded register items for literal-pool architectures, admitted from svd_xml.",
  ),
  max_svd_expanded_chars: parameterBudgetSchema(
    FIRMWARE_MMIO_BUDGETS.max_svd_expanded_chars,
  ).describe(
    "Split-immediate architectures: maximum peripheral and register name characters expanded from svd_xml.",
  ),
  max_representation_bytes: parameterBudgetSchema(
    FIRMWARE_MMIO_BUDGETS.max_representation_bytes,
  ).describe("Maximum UTF-8 report bytes admitted before Evidence is built."),
  max_file_bytes: parameterBudgetSchema(
    FIRMWARE_MMIO_BUDGETS.max_file_bytes,
  ).describe("Maximum input file size admitted for reading."),
});

export type InspectFirmwareMmioInput = z.output<
  typeof inspectFirmwareMmioInputSchema
>;

/** Region kinds that identify memory-mapped peripheral space. */
const MMIO_REGION_KINDS = [
  "svd_peripheral",
  "cortex_m_ppb_scs",
  "cortex_m_peripheral",
  "esp_peripheral",
  "mips_kseg1_mmio",
  "architectural_mmio",
] as const;

export const firmwareMmioRegionKindSchema = z.enum([
  ...MMIO_REGION_KINDS,
  "cortex_m_sram",
  "esp_sram_rtc",
  "mapped_image",
  "other",
]);
export type FirmwareMmioRegionKind = z.infer<
  typeof firmwareMmioRegionKindSchema
>;

export const isMmioRegionKind = (kind: FirmwareMmioRegionKind): boolean =>
  (MMIO_REGION_KINDS as readonly string[]).includes(kind);

export const firmwareMmioAttributionBasisSchema = z.enum([
  "explicit_profile",
  "architecture_manual",
  "address_map_convention",
  "observed_bounds",
  "unclassified",
]);
export type FirmwareMmioAttributionBasis = z.infer<
  typeof firmwareMmioAttributionBasisSchema
>;

const UNPROFILED_BASIS: Readonly<
  Record<FirmwareMmioRegionKind, FirmwareMmioAttributionBasis>
> = {
  svd_peripheral: "explicit_profile",
  cortex_m_ppb_scs: "architecture_manual",
  mips_kseg1_mmio: "architecture_manual",
  cortex_m_peripheral: "address_map_convention",
  esp_peripheral: "address_map_convention",
  architectural_mmio: "address_map_convention",
  cortex_m_sram: "address_map_convention",
  esp_sram_rtc: "address_map_convention",
  mapped_image: "observed_bounds",
  other: "unclassified",
};

/** How a region was established: a CMSIS-SVD match, else what the region kind rests on. */
export const mmioAttributionBasis = (
  regionKind: FirmwareMmioRegionKind,
  svdMatched: boolean,
): FirmwareMmioAttributionBasis =>
  svdMatched ? "explicit_profile" : UNPROFILED_BASIS[regionKind];

export const firmwareMmioAccessKindSchema = z.enum([
  "load",
  "store",
  "address_materialization",
]);
export type FirmwareMmioAccessKind = z.infer<
  typeof firmwareMmioAccessKindSchema
>;

const hexAddressSchema = z.string().regex(/^0x[0-9a-f]+$/u);

const literalPoolSourceSchema = z.strictObject({
  disassembly: z.string().min(1),
  pool_offset: z.number().int().min(0),
  pool_address: hexAddressSchema,
});

const splitImmediateSourceSchema = z.strictObject({
  pattern: z.string().min(1),
  high_offset: z.number().int().min(0),
  high_address: hexAddressSchema,
  high_mnemonic: z.string().min(1),
});

export const firmwareMmioAccessSchema = z.strictObject({
  instruction_offset: z.number().int().min(0),
  instruction_address: hexAddressSchema,
  mnemonic: z.string().min(1),
  address_register: z.string().min(1),
  access_kind: firmwareMmioAccessKindSchema,
  access_width_bytes: z.number().int().min(1).max(8).nullable(),
  address: hexAddressSchema,
  physical_address: hexAddressSchema.nullable(),
  region_kind: firmwareMmioRegionKindSchema,
  architectural_block: z.string().nullable(),
  peripheral_name: z.string().nullable(),
  peripheral_base: hexAddressSchema.nullable(),
  register_offset: hexAddressSchema.nullable(),
  register_name: z.string().nullable(),
  source: z
    .union([literalPoolSourceSchema, splitImmediateSourceSchema])
    .describe("Decoder facts; decoder.kind names which shape applies."),
});
export type FirmwareMmioAccess = z.infer<typeof firmwareMmioAccessSchema>;

export const firmwareMmioPeripheralGroupSchema = z.strictObject({
  base_address: hexAddressSchema,
  region_kind: firmwareMmioRegionKindSchema,
  basis: firmwareMmioAttributionBasisSchema,
  peripheral_name: z.string().nullable(),
  architectural_block: z.string().nullable(),
  access_count: z.number().int().min(1),
  load_count: z.number().int().min(0),
  store_count: z.number().int().min(0),
  materialization_count: z.number().int().min(0),
  distinct_address_count: z.number().int().min(1),
  distinct_addresses: z.array(hexAddressSchema),
  register_names: z.array(z.string()),
  sample_instruction_addresses: z.array(hexAddressSchema),
});
export type FirmwareMmioPeripheralGroup = z.infer<
  typeof firmwareMmioPeripheralGroupSchema
>;

const decoderFactsSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("literal_pool"),
    resolved_pool_loads: z.number().int().min(0),
    distinct_pool_slots: z.number().int().min(0),
    out_of_image_pool_targets: z.number().int().min(0),
    suppressed_pool_slot_overlaps: z.number().int().min(0),
  }),
  z.strictObject({
    kind: z.literal("split_immediate"),
    decoded_instructions: z.number().int().min(0),
    max_window_instructions: z.number().int().min(1),
  }),
]);

export const firmwareMmioReportSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    bytes: z.number().int().min(0),
  }),
  architecture: firmwareMmioArchitectureSchema,
  base_address: hexAddressSchema,
  mmio_only: z.boolean(),
  scan_range: z.strictObject({
    start: z.number().int().min(0),
    end: z.number().int().min(0),
  }),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    available_from_offset_bytes: z.number().int().min(0),
  }),
  decoder: decoderFactsSchema,
  counts: z.strictObject({
    candidate_accesses: z.number().int().min(0),
    mmio_accesses: z.number().int().min(0),
    loads: z.number().int().min(0),
    stores: z.number().int().min(0),
    address_materializations: z.number().int().min(0),
  }),
  svd_profile: z.strictObject({
    supplied: z.boolean(),
    peripheral_count: z.number().int().min(0),
    matched_access_count: z.number().int().min(0),
    exact_register_match_count: z.number().int().min(0),
  }),
  accesses: z.array(firmwareMmioAccessSchema),
  peripheral_groups: z.array(firmwareMmioPeripheralGroupSchema),
  anomalies: z.array(z.string()),
  limitations: z.array(z.string()),
});
export type FirmwareMmioReport = z.infer<typeof firmwareMmioReportSchema>;

/** Verify that stored access-kind counts match `accesses`. */
export const mmioAccessCountsMatch = (report: FirmwareMmioReport): boolean => {
  // not-an-allowance: recount of load accesses
  let loads = 0;
  // not-an-allowance: recount of store accesses
  let stores = 0;
  // not-an-allowance: recount of address materializations
  let materializations = 0;
  for (const access of report.accesses) {
    if (access.access_kind === "load") loads += 1;
    else if (access.access_kind === "store") stores += 1;
    else materializations += 1;
  }
  return (
    loads === report.counts.loads &&
    stores === report.counts.stores &&
    materializations === report.counts.address_materializations &&
    report.accesses.length <= report.counts.candidate_accesses
  );
};
