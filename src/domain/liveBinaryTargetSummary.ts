import { z } from "zod";

import {
  BINARY_ARCHITECTURES,
  HEADER_ARCHITECTURE_EXCLUSIONS,
  RAW_ONLY_ARCHITECTURES,
} from "./binaryTargetTypes.js";
import { digestSchema } from "./digests.js";
import { localPathStringSchema } from "./localPath.js";
import { machODebugCompanionCommitmentShape } from "./machoDebugCompanion.js";
import {
  binaryArchitectureSchema,
  rawBinaryBaseAddressSchema,
  rawBinaryEntryPointSchema,
  rawBinaryVectorTableAddressSchema,
} from "./rawBinary.js";
import { architectureVariantSchema } from "./architectureVariant.js";
import { targetFormatsOfKind } from "./targetFormats.js";

const architectureSchema = z.enum(BINARY_ARCHITECTURES);
const headerArchitectureSchema = architectureSchema.exclude(
  HEADER_ARCHITECTURE_EXCLUSIONS,
);
const identity = {
  path: z.string(),
  sha256: digestSchema,
  caller_input_path: localPathStringSchema
    .exactOptional()
    .describe(
      "Verbatim selected path when it differs from the inspected file path.",
    ),
};
const debugCompanionSchema = z
  .object(machODebugCompanionCommitmentShape)
  .exactOptional()
  .describe(
    "Caller-selected dSYM companion admitted for this Mach-O target; omitted when none was admitted.",
  );
const executable = { ...identity, kind: z.literal("executable") };
const canonicalArmAddressSchema = z
  .string()
  .regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,7})$/u);

export const liveBinaryTargetSummaryVariants = [
  z.object({
    ...executable,
    format: z.literal("elf"),
    architecture: architectureSchema.exclude([
      ...RAW_ONLY_ARCHITECTURES,
      "arm64_32",
    ]),
  }),
  z.object({
    ...executable,
    format: z.literal("mach-o"),
    architecture: z.enum([...headerArchitectureSchema.options, "arm64_32"]),
    debug_companion: debugCompanionSchema,
  }),
  z.object({
    ...executable,
    format: z.literal("mach-o-universal"),
    architecture: headerArchitectureSchema,
    debug_companion: debugCompanionSchema,
  }),
  z.object({
    ...executable,
    format: z.enum(["pe", "dos-mz", "dos-com"]),
    architecture: headerArchitectureSchema,
  }),
  z.object({
    ...executable,
    format: z.literal("raw-binary"),
    architecture: binaryArchitectureSchema,
    entry_point: rawBinaryEntryPointSchema.describe(
      "Canonical code entry where execution is seeded. Raw file offset 0 is also mapped here unless base_address is present.",
    ),
    base_address: rawBinaryBaseAddressSchema
      .exactOptional()
      .describe(
        "Canonical address of raw file offset 0. Present when the load names a separate base or an architecture_variant.",
      ),
    architecture_variant: architectureVariantSchema.exactOptional(),
    vector_table_address: rawBinaryVectorTableAddressSchema
      .exactOptional()
      .describe(
        "Canonical address of the vector table whose Reset word gave entry_point. Present only when entry_point was omitted.",
      ),
  }),
  z.object({
    ...executable,
    format: z.literal("gamecube-dol"),
    architecture: z.literal("powerpc"),
    entry_point: rawBinaryEntryPointSchema.describe(
      "Canonical entry address taken from the caller-selected DOL header.",
    ),
  }),
  z.object({
    ...executable,
    format: z.literal("intel-hex-program"),
    architecture: z.literal("arm"),
    architecture_variant: architectureVariantSchema,
    vector_table_address: canonicalArmAddressSchema.describe(
      "Canonical address of the caller-selected vector table.",
    ),
    entry_point: canonicalArmAddressSchema.describe(
      "Canonical code address derived from the vector table's Reset word.",
    ),
  }),
  z.object({
    ...identity,
    kind: z.literal("database"),
    format: z.literal("analysis-database"),
    architecture: z.null(),
  }),
  z.object({
    ...identity,
    kind: z.literal("archive"),
    format: z.enum(
      targetFormatsOfKind("archive").filter(
        (format) => format !== "esp-flash-image",
      ),
    ),
    architecture: z.null(),
  }),
  z.object({
    ...identity,
    kind: z.literal("archive"),
    format: z.literal("esp-flash-image"),
    architecture: z.null(),
    flash_offset: z
      .number()
      .int()
      .min(0)
      .max(0xffff_ffff)
      .nullable()
      .describe(
        "Caller-selected flash address of the dump's first byte; null reads it as flash address 0.",
      ),
    partition_table_offset: z
      .number()
      .int()
      .min(0)
      .max(0xffff_ffff)
      .nullable()
      .describe(
        "Caller-selected partition table address; null tries 0x8000, then a scan.",
      ),
  }),
  z.object({
    ...identity,
    kind: z.literal("artifact"),
    format: z.enum(targetFormatsOfKind("artifact")),
    architecture: z.null(),
  }),
] as const;

export const liveBinaryTargetSummarySchema = z.discriminatedUnion(
  "format",
  liveBinaryTargetSummaryVariants,
);
