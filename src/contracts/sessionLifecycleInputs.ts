import {
  TARGET_FORMAT_HINTS,
  type TargetFormatHint,
} from "../domain/targetFormats.js";
import { absoluteLocalPathStringSchema } from "../domain/localPath.js";
import {
  binaryArchitectureSchema,
  rawBinaryBaseAddressSchema,
  rawBinaryEntryPointSchema,
  rawBinarySelectionError,
  rawBinaryVectorTableAddressSchema,
  type NativeLoadSelection,
} from "../domain/rawBinary.js";
import { architectureVariantSchema } from "../domain/architectureVariant.js";
import { z } from "zod";
import {
  espFlashAddressSchema,
  espFlashSelectionError,
  parseEspFlashAddress,
} from "../domain/firmware/espFlashSelection.js";
import { analysisProviderSelectorSchema } from "../domain/providerSelection.js";
import { FUNCTION_BOUNDS_ONLY_REQUIRES_PATH } from "../domain/functionBounds.js";

const dsymPathSchema = absoluteLocalPathStringSchema.describe(
  "Absolute path to a caller-selected .dSYM bundle with a DWARF member matching the Mach-O executable's selected CPU slice and LC_UUID. Omission preserves automatic sibling discovery for Ghidra.",
);

const pdbPathSchema = absoluteLocalPathStringSchema.describe(
  "Absolute path to a caller-selected PDB for a PE executable. REA reads its GUID and age and admits it only when they equal the PE CodeView record; a matching file name alone is not enough. No symbol server or sibling file is searched. Ghidra only.",
);

const snapshotPathSchema = absoluteLocalPathStringSchema.describe(
  "Absolute local filesystem path for the analysis snapshot; relative paths are rejected.",
);

const binaryTargetPathSchema = absoluteLocalPathStringSchema.describe(
  "Absolute local filesystem path for the analysis target; relative paths are rejected.",
);

export const openBinaryLoadSelection = (input: {
  readonly format?: TargetFormatHint | undefined;
  readonly architecture?: NativeLoadSelection["architecture"] | undefined;
  readonly entry_point?: string | undefined;
  readonly base_address?: string | undefined;
  readonly architecture_variant?:
    | NativeLoadSelection["architectureVariant"]
    | undefined;
  readonly vector_table_address?: string | undefined;
}): NativeLoadSelection => ({
  ...(input.format === undefined ? {} : { format: input.format }),
  ...(input.architecture === undefined
    ? {}
    : { architecture: input.architecture }),
  ...(input.entry_point === undefined ? {} : { entryPoint: input.entry_point }),
  ...(input.base_address === undefined
    ? {}
    : { baseAddress: input.base_address }),
  ...(input.architecture_variant === undefined
    ? {}
    : { architectureVariant: input.architecture_variant }),
  ...(input.vector_table_address === undefined
    ? {}
    : { vectorTableAddress: input.vector_table_address }),
});

const targetFormatHintSchema = z.enum(TARGET_FORMAT_HINTS);

export const openBinaryInputSchema = z
  .strictObject({
    path: binaryTargetPathSchema,
    format: targetFormatHintSchema
      .optional()
      .describe(
        "Explicit interpretation: dos-com or raw-binary (headerless), gamecube-dol (GameCube/Wii DOL, never auto-detected), esp-flash-image (an ESP flash dump read with flash_offset and partition_table_offset), or esp8266-image (an ESP8266 firmware image, never auto-detected because it shares the ESP32 image magic). Omission preserves header-based detection.",
      ),
    architecture: binaryArchitectureSchema
      .optional()
      .describe(
        "Caller-supplied CPU family. Required with format=raw-binary; rejected otherwise. format=gamecube-dol takes powerpc from the header, so it must be omitted.",
      ),
    entry_point: rawBinaryEntryPointSchema
      .optional()
      .describe(
        "Caller-supplied code entry address (0xhex). Without base_address, file offset 0 is also mapped here. Required with format=raw-binary unless architecture_variant is given; rejected otherwise. Optional with format=gamecube-dol; must equal the DOL header entry.",
      ),
    base_address: rawBinaryBaseAddressSchema
      .optional()
      .describe(
        "Address of raw file offset 0 (0xhex), separate from entry_point. Only with architecture_variant.",
      ),
    architecture_variant: architectureVariantSchema
      .optional()
      .describe(
        "ARM M-profile variant of a raw image (raw dumps do not record it), decoded in Thumb state. Requires format=raw-binary, architecture=arm and base_address; an odd entry_point is refused.",
      ),
    vector_table_address: rawBinaryVectorTableAddressSchema
      .optional()
      .describe(
        "Address of the M-profile vector table (0xhex) when it is not at base_address, such as after a bootloader header. Only when entry_point is omitted.",
      ),
    flash_offset: espFlashAddressSchema
      .optional()
      .describe(
        "Flash address (0xhex) of the dump's first byte, when it does not start at flash address 0. Only with format=esp-flash-image.",
      ),
    partition_table_offset: espFlashAddressSchema
      .optional()
      .describe(
        "Flash address (0xhex, a multiple of 0x1000) of the partition table, which disables the table scan. Only with format=esp-flash-image.",
      ),
    function_bounds_path: absoluteLocalPathStringSchema
      .optional()
      .describe(
        "Absolute path of a function map the caller trusts over discovery: one START-END (END exclusive) or START+SIZE per line, optional =NAME, # comments. Each range is exactly one function; ranges must not overlap. Kuna only.",
      ),
    function_bounds_only: z
      .boolean()
      .optional()
      .describe(
        "Drop functions discovered outside the map, so the inventory is the map. Only with function_bounds_path.",
      ),
    provider_id: analysisProviderSelectorSchema.optional(),
    snapshot_path: snapshotPathSchema.optional(),
    dsym_path: dsymPathSchema.optional(),
    pdb_path: pdbPathSchema.optional(),
  })
  .superRefine((value, context) => {
    if (value.pdb_path !== undefined && value.format !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["pdb_path"],
        message:
          "pdb_path applies only to detected PE executable targets, not to explicit format selections",
      });
    }
    if (value.dsym_path !== undefined && value.format !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["dsym_path"],
        message:
          "dsym_path applies only to detected Mach-O executable targets, not to explicit format selections",
      });
    }
    if (
      value.function_bounds_only !== undefined &&
      value.function_bounds_path === undefined
    )
      context.addIssue({
        code: "custom",
        path: ["function_bounds_only"],
        message: FUNCTION_BOUNDS_ONLY_REQUIRES_PATH,
      });
    const flash = espFlashSelectionError({
      format: value.format,
      flashOffset:
        value.flash_offset === undefined
          ? undefined
          : parseEspFlashAddress(value.flash_offset),
      partitionTableOffset:
        value.partition_table_offset === undefined
          ? undefined
          : parseEspFlashAddress(value.partition_table_offset),
    });
    if (flash !== undefined)
      context.addIssue({
        code: "custom",
        path: [
          value.partition_table_offset === undefined
            ? "flash_offset"
            : "partition_table_offset",
        ],
        message: flash,
      });
    const pairing = rawBinarySelectionError(openBinaryLoadSelection(value));
    if (pairing === undefined) return;
    context.addIssue({
      code: "custom",
      path: [pairing.field],
      message: pairing.message,
    });
  });

export const openBundleResourcesInputSchema = z.strictObject({
  path: binaryTargetPathSchema,
});

export const closeBinaryInputSchema = z.strictObject({
  snapshot_path: snapshotPathSchema.optional(),
  overwrite: z.boolean().default(false),
});

export const resetInvestigationInputSchema = z.strictObject({
  save_path: absoluteLocalPathStringSchema
    .describe(
      "Absolute path for a complete Evidence bundle saved before clearing records.",
    )
    .optional(),
  overwrite: z.boolean().default(false),
});

export const openBinaryTargetSelection = (
  input: Pick<
    z.output<typeof openBinaryInputSchema>,
    | "format"
    | "architecture"
    | "entry_point"
    | "base_address"
    | "architecture_variant"
    | "vector_table_address"
    | "dsym_path"
    | "pdb_path"
    | "flash_offset"
    | "partition_table_offset"
    | "function_bounds_path"
    | "function_bounds_only"
  >,
) => ({
  loadSelection: openBinaryLoadSelection(input),
  ...(input.dsym_path === undefined ? {} : { dsymPath: input.dsym_path }),
  ...(input.pdb_path === undefined ? {} : { pdbPath: input.pdb_path }),
  ...(input.function_bounds_path === undefined
    ? {}
    : {
        functionBounds: {
          path: input.function_bounds_path,
          only: input.function_bounds_only === true,
        },
      }),
  ...(input.flash_offset === undefined &&
  input.partition_table_offset === undefined
    ? {}
    : {
        espFlash: {
          ...(input.flash_offset === undefined
            ? {}
            : { flashOffset: parseEspFlashAddress(input.flash_offset) }),
          ...(input.partition_table_offset === undefined
            ? {}
            : {
                partitionTableOffset: parseEspFlashAddress(
                  input.partition_table_offset,
                ),
              }),
        },
      }),
});
