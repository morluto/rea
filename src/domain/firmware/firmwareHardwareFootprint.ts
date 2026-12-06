import { z } from "zod";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

export const FIRMWARE_HARDWARE_FOOTPRINT_FORMAT =
  "firmware-hardware-footprint" as const;

export const FIRMWARE_MAX_ENTRIES_SETTING = "firmware.max_entries" as const;
export const FIRMWARE_MAX_REPRESENTATION_BYTES_SETTING =
  "firmware.max_representation_bytes" as const;

export const FOOTPRINT_ARCHITECTURES = [
  "arm-thumb",
  "arm-a32",
  "riscv32",
  "riscv64",
  "xtensa",
  "m68k",
] as const;

export const footprintArchitectureSchema = z.enum(FOOTPRINT_ARCHITECTURES);
export type FootprintArchitecture = z.infer<typeof footprintArchitectureSchema>;

export const DEFAULT_FOOTPRINT_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_FOOTPRINT_FILE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_FOOTPRINT_MAX_SCAN_BYTES = 256 * 1024;
export const MAX_FOOTPRINT_SCAN_BYTES = 4 * 1024 * 1024;
export const DEFAULT_FOOTPRINT_MAX_APERTURES = 256;
export const MAX_FOOTPRINT_APERTURES = 4_096;
export const DEFAULT_FOOTPRINT_MAX_REPRESENTATION_BYTES = 4 * 1024 * 1024;
export const MAX_FOOTPRINT_REPRESENTATION_BYTES = 16 * 1024 * 1024;

export const FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS = {
  max_file_bytes: {
    minimum: 4,
    maximum: MAX_FOOTPRINT_FILE_BYTES,
    default_value: DEFAULT_FOOTPRINT_MAX_FILE_BYTES,
    unit: "bytes",
  },
  max_scan_bytes: {
    minimum: 4,
    maximum: MAX_FOOTPRINT_SCAN_BYTES,
    default_value: DEFAULT_FOOTPRINT_MAX_SCAN_BYTES,
    unit: "bytes",
  },
  max_apertures: {
    minimum: 1,
    maximum: MAX_FOOTPRINT_APERTURES,
    default_value: DEFAULT_FOOTPRINT_MAX_APERTURES,
    unit: "count",
  },
  max_representation_bytes: {
    minimum: 1024,
    maximum: MAX_FOOTPRINT_REPRESENTATION_BYTES,
    default_value: DEFAULT_FOOTPRINT_MAX_REPRESENTATION_BYTES,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;

export type FirmwareHardwareFootprintBudget =
  keyof typeof FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS;

export const firmwareHardwareFootprintBudgetLimit: (
  parameter: FirmwareHardwareFootprintBudget,
  effectiveValue: number,
) => AnalysisParameterLimit = parameterBudgetLimitFor(
  FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS,
);

const optionalHexAddressSchema = z
  .string()
  .regex(
    /^0x[0-9a-fA-F]{1,16}$/u,
    "Hex address must start with 0x followed by 1 to 16 hex digits",
  );

export const inspectFirmwareHardwareFootprintInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Local bare-metal firmware binary or flash dump to triage in one pass for architecture/base-address candidates, active MMIO apertures, SoC family signatures, and present hardware subsystems without executing code.",
  ),
  architecture_hint: footprintArchitectureSchema
    .nullable()
    .default(null)
    .describe(
      "Optional caller-known architecture hint (arm-thumb, arm-a32, riscv32, riscv64, xtensa, or m68k); when null, probes all supported bare-metal headers and instruction streams.",
    ),
  base_address_hint: optionalHexAddressSchema
    .nullable()
    .default(null)
    .describe(
      "Optional caller-known load base address in hex; when null, candidate base addresses are derived from observed reset vectors and pointer clusters.",
    ),
  scan_offset: z
    .int()
    .nonnegative()
    .multipleOf(4, "scan_offset must be 4-byte aligned")
    .default(0)
    .describe(
      "4-byte aligned byte offset within path where single-pass footprint scanning starts.",
    ),
  max_scan_bytes: parameterBudgetSchema(
    FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS.max_scan_bytes,
  ).describe("Maximum firmware bytes examined from scan_offset."),
  max_apertures: z
    .number()
    .int()
    .min(FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS.max_apertures.minimum)
    .max(FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS.max_apertures.maximum)
    .exactOptional()
    .describe(
      `Maximum distinct 4 KiB MMIO aperture pages retained before refusing (default ${String(DEFAULT_FOOTPRINT_MAX_APERTURES)}, range 1..${String(MAX_FOOTPRINT_APERTURES)}). Overrides ${FIRMWARE_MAX_ENTRIES_SETTING} for this call.`,
    ),
  max_representation_bytes: z
    .number()
    .int()
    .min(FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS.max_representation_bytes.minimum)
    .max(FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS.max_representation_bytes.maximum)
    .exactOptional()
    .describe(
      `Maximum UTF-8 report representation bytes admitted before Evidence construction (default ${String(DEFAULT_FOOTPRINT_MAX_REPRESENTATION_BYTES)}, range 1024..${String(MAX_FOOTPRINT_REPRESENTATION_BYTES)}). Overrides ${FIRMWARE_MAX_REPRESENTATION_BYTES_SETTING} for this call.`,
    ),
  max_file_bytes: parameterBudgetSchema(
    FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS.max_file_bytes,
  ).describe("Maximum firmware file size in bytes."),
});

export type InspectFirmwareHardwareFootprintInput = z.infer<
  typeof inspectFirmwareHardwareFootprintInputSchema
>;

export const footprintArchitectureCandidateSchema = z.strictObject({
  architecture: footprintArchitectureSchema,
  endianness: z.enum(["little", "big"]),
  candidate_base_address: z.string().nullable(),
  initial_stack_pointer: z.string().nullable(),
  entry_address: z.string().nullable(),
  score: z.int().min(0).max(100),
  basis: z.enum([
    "caller_hint",
    "vector_header_and_instructions",
    "instruction_stream_heuristic",
  ]),
  supporting_observations: z.array(z.string()),
});

export type FootprintArchitectureCandidate = z.infer<
  typeof footprintArchitectureCandidateSchema
>;

export const footprintMmioApertureSchema = z.strictObject({
  page_base_address: z.string(),
  reference_count: z.int().positive(),
  distinct_offset_count: z.int().positive(),
  omitted_offset_count: z.int().nonnegative(),
  distinct_offsets: z.array(z.string()),
  region_role: z.enum([
    "cortex_m_scs_ppb",
    "vendor_mmio_peripheral",
    "riscv_clint",
    "riscv_plic",
    "esp_dport_or_periph",
    "rp2040_sio",
    "ficr_uicr_config",
  ]),
});

export type FootprintMmioAperture = z.infer<typeof footprintMmioApertureSchema>;

export const footprintSocFamilyMatchSchema = z.strictObject({
  family_id: z.enum([
    "stm32_gd32_cortex_m",
    "nordic_nrf5x",
    "raspberry_pi_rp2040_rp2350",
    "espressif_esp32_family",
    "nxp_imxrt_kinetis",
    "riscv_clint_plic_platform",
  ]),
  display_name: z.string(),
  matched_apertures: z.array(z.string()),
  basis: z.literal("address_aperture_signature"),
});

export type FootprintSocFamilyMatch = z.infer<
  typeof footprintSocFamilyMatchSchema
>;

export const footprintSubsystemPresenceSchema = z.strictObject({
  vector_table: z.boolean(),
  mmio_peripherals: z.boolean(),
  system_timers_or_irqs: z.boolean(),
  memory_protection_mpu_pmp: z.boolean(),
  hardware_watchdog: z.boolean(),
  fpu_coprocessor_setup: z.boolean(),
});

export const footprintRecommendedProbeSchema = z.strictObject({
  operation: z.string(),
  reason: z.string(),
  suggested_arguments: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean()]),
  ),
});

export type FootprintRecommendedProbe = z.infer<
  typeof footprintRecommendedProbeSchema
>;

export const firmwareHardwareFootprintReportSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    size_bytes: z.int().nonnegative(),
  }),
  scan_range: z.strictObject({
    start: z.int().nonnegative(),
    end: z.int().nonnegative(),
  }),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    examined_bytes: z.int().nonnegative(),
    available_from_offset_bytes: z.int().nonnegative(),
  }),
  architecture_candidates: z.array(footprintArchitectureCandidateSchema),
  mmio_apertures: z.array(footprintMmioApertureSchema),
  soc_family_matches: z.array(footprintSocFamilyMatchSchema),
  active_subsystems: footprintSubsystemPresenceSchema,
  recommended_probes: z.array(footprintRecommendedProbeSchema),
  counts: z.strictObject({
    architecture_candidate_count: z.int().nonnegative(),
    mmio_aperture_count: z.int().nonnegative(),
    soc_family_match_count: z.int().nonnegative(),
    recommended_probe_count: z.int().nonnegative(),
  }),
  limitations: z.array(z.string()),
});

export type FirmwareHardwareFootprintReport = z.infer<
  typeof firmwareHardwareFootprintReportSchema
>;

export const formatFootprintHex = (value: bigint): string =>
  `0x${value.toString(16)}`;

/** Hardware subsystems observed during one footprint scan, shared by every ISA decoder. */
export interface SubsystemFlags {
  vectorTable: boolean;
  timersOrIrqs: boolean;
  mpuOrPmp: boolean;
  watchdog: boolean;
  fpuSetup: boolean;
}

export const emptySubsystemFlags = (): SubsystemFlags => ({
  vectorTable: false,
  timersOrIrqs: false,
  mpuOrPmp: false,
  watchdog: false,
  fpuSetup: false,
});

export const mergeSubsystemFlags = (
  target: SubsystemFlags,
  source: SubsystemFlags,
): void => {
  if (source.vectorTable) target.vectorTable = true;
  if (source.timersOrIrqs) target.timersOrIrqs = true;
  if (source.mpuOrPmp) target.mpuOrPmp = true;
  if (source.watchdog) target.watchdog = true;
  if (source.fpuSetup) target.fpuSetup = true;
};
