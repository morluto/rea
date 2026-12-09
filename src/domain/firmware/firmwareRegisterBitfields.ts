import { z } from "zod";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { MAX_SVD_XML_CHARS } from "./firmwareMmio.js";
import { SVD_PARAMETER_BUDGETS } from "./firmwareSvdBudgets.js";

export const FIRMWARE_REGISTER_BITFIELDS_FORMAT =
  "firmware-register-bitfields" as const;

export const BITFIELD_ARCHITECTURES = [
  "arm-thumb",
  "arm-a32",
  "riscv32",
  "riscv64",
  "mips32le",
] as const;

export const bitfieldArchitectureSchema = z.enum(BITFIELD_ARCHITECTURES);
export type BitfieldArchitecture = z.infer<typeof bitfieldArchitectureSchema>;

export const DEFAULT_BITFIELD_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_BITFIELD_FILE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_BITFIELD_MAX_SCAN_BYTES = 256 * 1024;
export const MAX_BITFIELD_SCAN_BYTES = 4 * 1024 * 1024;
export const DEFAULT_BITFIELD_MAX_OPERATIONS = 1_024;
export const MAX_BITFIELD_OPERATIONS = 16_384;
export const DEFAULT_BITFIELD_SVD_XML_BYTES = 8 * 1024 * 1024;
export const MAX_BITFIELD_SVD_XML_BYTES = MAX_SVD_XML_CHARS;
/** The CMSIS-SVD XML node budget shares the shared SVD parser budget owner's values. */
export const DEFAULT_BITFIELD_SVD_XML_NODES =
  SVD_PARAMETER_BUDGETS.max_svd_xml_nodes.default_value;
export const MAX_BITFIELD_SVD_XML_NODES =
  SVD_PARAMETER_BUDGETS.max_svd_xml_nodes.maximum;
/**
 * Expansion here also charges every retained field and enumerated value, which
 * the MMIO peripheral map never keeps, so it needs its own larger budget.
 */
export const DEFAULT_BITFIELD_SVD_EXPANDED_CHARS = 2 * 1024 * 1024;
export const MAX_BITFIELD_SVD_EXPANDED_CHARS = 16 * 1024 * 1024;
export const DEFAULT_BITFIELD_MAX_REPRESENTATION_BYTES = 8 * 1024 * 1024;
export const MAX_BITFIELD_REPRESENTATION_BYTES = 32 * 1024 * 1024;

export const FIRMWARE_REGISTER_BITFIELDS_BUDGETS = {
  max_file_bytes: {
    minimum: 4,
    maximum: MAX_BITFIELD_FILE_BYTES,
    default_value: DEFAULT_BITFIELD_MAX_FILE_BYTES,
    unit: "bytes",
  },
  max_scan_bytes: {
    minimum: 4,
    maximum: MAX_BITFIELD_SCAN_BYTES,
    default_value: DEFAULT_BITFIELD_MAX_SCAN_BYTES,
    unit: "bytes",
  },
  max_operations: {
    minimum: 1,
    maximum: MAX_BITFIELD_OPERATIONS,
    default_value: DEFAULT_BITFIELD_MAX_OPERATIONS,
    unit: "count",
  },
  max_svd_xml_bytes: {
    minimum: 64,
    maximum: MAX_BITFIELD_SVD_XML_BYTES,
    default_value: DEFAULT_BITFIELD_SVD_XML_BYTES,
    unit: "bytes",
  },
  max_svd_xml_nodes: {
    minimum: 16,
    maximum: MAX_BITFIELD_SVD_XML_NODES,
    default_value: DEFAULT_BITFIELD_SVD_XML_NODES,
    unit: "count",
  },
  max_svd_expanded_chars: {
    minimum: 256,
    maximum: MAX_BITFIELD_SVD_EXPANDED_CHARS,
    default_value: DEFAULT_BITFIELD_SVD_EXPANDED_CHARS,
    unit: "count",
  },
  max_representation_bytes: {
    minimum: 1024,
    maximum: MAX_BITFIELD_REPRESENTATION_BYTES,
    default_value: DEFAULT_BITFIELD_MAX_REPRESENTATION_BYTES,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;

export type FirmwareRegisterBitfieldsBudget =
  keyof typeof FIRMWARE_REGISTER_BITFIELDS_BUDGETS;

export const firmwareRegisterBitfieldsBudgetLimit: (
  parameter: FirmwareRegisterBitfieldsBudget,
  effectiveValue: number,
) => AnalysisParameterLimit = parameterBudgetLimitFor(
  FIRMWARE_REGISTER_BITFIELDS_BUDGETS,
);

const hexAddressSchema = z
  .string()
  .regex(
    /^0x[0-9a-fA-F]{1,16}$/u,
    "Hex address must start with 0x followed by 1 to 16 hex digits",
  );

export const inspectFirmwareRegisterBitfieldsInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Local bare-metal firmware binary to decode MMIO read-modify-write bitmasks, status-bit polling loops, and touch-only CMSIS-SVD register bitfields from without executing code.",
  ),
  architecture: bitfieldArchitectureSchema.describe(
    "Instruction set architecture: arm-thumb, arm-a32, riscv32, riscv64, or mips32le.",
  ),
  base_address: hexAddressSchema.describe(
    "Explicit hex load base address for file offset 0.",
  ),
  scan_offset: z
    .int()
    .nonnegative()
    .default(0)
    .describe(
      "Instruction-aligned byte offset within path where scanning begins.",
    ),
  svd_xml: z
    .string()
    .min(1)
    .max(MAX_BITFIELD_SVD_XML_BYTES)
    .optional()
    .describe(
      "Optional CMSIS-SVD XML document; only registers and bitfields actually touched in the scanned instruction stream are projected into the output.",
    ),
  max_scan_bytes: parameterBudgetSchema(
    FIRMWARE_REGISTER_BITFIELDS_BUDGETS.max_scan_bytes,
  ).describe("Maximum instruction stream bytes examined from scan_offset."),
  max_operations: parameterBudgetSchema(
    FIRMWARE_REGISTER_BITFIELDS_BUDGETS.max_operations,
  ).describe(
    "Maximum decoded MMIO bitfield operations and polling loops retained before truncating.",
  ),
  max_svd_xml_bytes: parameterBudgetSchema(
    FIRMWARE_REGISTER_BITFIELDS_BUDGETS.max_svd_xml_bytes,
  ).describe("Maximum UTF-8 bytes admitted in svd_xml before XML parsing."),
  max_svd_xml_nodes: parameterBudgetSchema(
    FIRMWARE_REGISTER_BITFIELDS_BUDGETS.max_svd_xml_nodes,
  ).describe("Maximum XML nodes admitted when parsing svd_xml."),
  max_svd_expanded_chars: parameterBudgetSchema(
    FIRMWARE_REGISTER_BITFIELDS_BUDGETS.max_svd_expanded_chars,
  ).describe(
    "Maximum cumulative CMSIS-SVD register and bitfield metadata characters.",
  ),
  max_representation_bytes: parameterBudgetSchema(
    FIRMWARE_REGISTER_BITFIELDS_BUDGETS.max_representation_bytes,
  ).describe(
    "Maximum UTF-8 report representation bytes admitted before Evidence construction.",
  ),
  max_file_bytes: parameterBudgetSchema(
    FIRMWARE_REGISTER_BITFIELDS_BUDGETS.max_file_bytes,
  ).describe("Maximum firmware file size in bytes."),
});

export type InspectFirmwareRegisterBitfieldsInput = z.infer<
  typeof inspectFirmwareRegisterBitfieldsInputSchema
>;

export const decodedFieldEffectSchema = z.strictObject({
  field_name: z.string(),
  bit_range: z.string(),
  action: z.enum(["write_value", "set_bits", "clear_bits", "poll_mask"]),
  numeric_value: z.string(),
  enumerated_name: z.string().nullable(),
});

export type DecodedFieldEffect = z.infer<typeof decodedFieldEffectSchema>;

export const registerBitfieldOperationSchema = z.strictObject({
  operation_id: z.string(),
  kind: z.enum([
    "direct_constant_write",
    "read_modify_write",
    "status_poll_loop",
  ]),
  instruction_offset: z.int().nonnegative(),
  instruction_address: z.string(),
  target_address: z.string(),
  peripheral_name: z.string().nullable(),
  register_name: z.string().nullable(),
  written_value: z.string().nullable(),
  set_mask: z.string().nullable(),
  cleared_mask: z.string().nullable(),
  polled_mask: z.string().nullable(),
  poll_condition: z
    .enum(["wait_until_any_set", "wait_until_all_clear"])
    .nullable(),
  has_timeout_guard: z.boolean().nullable(),
  decoded_fields: z.array(decodedFieldEffectSchema),
});

export type RegisterBitfieldOperation = z.infer<
  typeof registerBitfieldOperationSchema
>;

export const touchedSvdRegisterSliceSchema = z.strictObject({
  target_address: z.string(),
  peripheral_name: z.string(),
  register_name: z.string(),
  access_count: z.int().positive(),
  touched_field_names: z.array(z.string()),
});

export type TouchedSvdRegisterSlice = z.infer<
  typeof touchedSvdRegisterSliceSchema
>;

export const bitfieldAnomalySchema = z.strictObject({
  code: z.enum([
    "unbounded_mmio_poll_loop",
    "write_to_read_only_bitfield",
    "reserved_bits_modified",
    "ambiguous_svd_register_address",
  ]),
  severity: z.enum(["warning", "error"]),
  instruction_address: z.string().nullable(),
  target_address: z.string(),
  detail: z.string(),
});

export type BitfieldAnomaly = z.infer<typeof bitfieldAnomalySchema>;

export const firmwareRegisterBitfieldsReportSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    size_bytes: z.int().nonnegative(),
  }),
  architecture: bitfieldArchitectureSchema,
  base_address: z.string(),
  scan_range: z.strictObject({
    start: z.int().nonnegative(),
    end: z.int().nonnegative(),
  }),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    examined_bytes: z.int().nonnegative(),
    available_from_offset_bytes: z.int().nonnegative(),
  }),
  svd_slicing: z.strictObject({
    supplied: z.boolean(),
    total_svd_registers_parsed: z.int().nonnegative(),
    touched_svd_registers_retained: z.int().nonnegative(),
  }),
  operations: z.array(registerBitfieldOperationSchema),
  touched_svd_registers: z.array(touchedSvdRegisterSliceSchema),
  anomalies: z.array(bitfieldAnomalySchema),
  counts: z.strictObject({
    operation_count: z.int().nonnegative(),
    rmw_operation_count: z.int().nonnegative(),
    poll_loop_count: z.int().nonnegative(),
    touched_register_count: z.int().nonnegative(),
    anomaly_count: z.int().nonnegative(),
  }),
  limitations: z.array(z.string()),
});

export type FirmwareRegisterBitfieldsReport = z.infer<
  typeof firmwareRegisterBitfieldsReportSchema
>;

export const formatBitfieldHex = (value: bigint): string =>
  `0x${value.toString(16)}`;
