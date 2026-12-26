import { OPEN_BINARY_TOOL_CONTRACT } from "../contracts/openBinaryToolContract.js";
import type { CliSessionTarget } from "./contractCliDescriptionTypes.js";

const NATIVE_OPEN_HELP = {
  format:
    "Explicit interpretation: dos-com or raw-binary (headerless), gamecube-dol (GameCube/Wii DOL, never auto-detected), or intel-hex-program (selected ARM M-profile program). Omission preserves header-based detection, which opens Intel HEX as an archive",
  architecture:
    "Caller-supplied CPU family. Required for raw-binary and intel-hex-program (arm). Omit for other formats",
  entryPoint:
    "Caller-supplied code entry (0xhex). Required for raw-binary unless --architecture-variant is given. The entry also supplies the raw load address unless --base-address is given. Optional for gamecube-dol and must match its header entry. Omit for intel-hex-program",
  baseAddress:
    "Address of raw file offset 0 (0xhex), separate from --entry-point. Only with raw-binary and --architecture-variant",
  architectureVariant:
    "ARM M-profile variant decoded in Thumb state. Requires --architecture arm. Required for intel-hex-program. With raw-binary it also requires --base-address",
  vectorTableAddress:
    "Address of the M-profile vector table (0xhex). Required for intel-hex-program as a 32-bit address aligned to 128 bytes. With raw-binary, overrides --base-address as the table location when --entry-point is omitted",
  functionBounds:
    "File of function ranges to trust over discovery, one START-END or START+SIZE per line with an optional =NAME (Kuna only)",
  functionBoundsOnly:
    "List only the functions in --function-bounds and drop every other one",
  provider:
    "Bind deep analysis to a provider ID or use deterministic auto selection",
  snapshot: "Load and update a local analysis snapshot",
} as const;

export const nativeTarget = (
  description: string,
  snapshot?: true | string,
): CliSessionTarget => ({
  description,
  open: {
    contract: OPEN_BINARY_TOOL_CONTRACT,
    fields: {
      ...(snapshot === undefined
        ? {}
        : {
            snapshot_path: {
              name: "snapshot",
              callerPath: true,
              description:
                snapshot === true ? NATIVE_OPEN_HELP.snapshot : snapshot,
            },
          }),
      format: {
        name: "target-format",
        values: ["dos-com", "raw-binary", "gamecube-dol", "intel-hex-program"],
        description: NATIVE_OPEN_HELP.format,
      },
      architecture: { description: NATIVE_OPEN_HELP.architecture },
      entry_point: {
        name: "entry-point",
        description: NATIVE_OPEN_HELP.entryPoint,
      },
      base_address: {
        name: "base-address",
        description: NATIVE_OPEN_HELP.baseAddress,
      },
      architecture_variant: {
        name: "architecture-variant",
        description: NATIVE_OPEN_HELP.architectureVariant,
      },
      vector_table_address: {
        name: "vector-table-address",
        description: NATIVE_OPEN_HELP.vectorTableAddress,
      },
      dsym_path: {
        name: "dsym-path",
        description: "Load a matching .dSYM bundle for a Mach-O executable",
      },
      function_bounds_path: {
        name: "function-bounds",
        callerPath: true,
        description: NATIVE_OPEN_HELP.functionBounds,
      },
      function_bounds_only: {
        name: "function-bounds-only",
        description: NATIVE_OPEN_HELP.functionBoundsOnly,
      },
      provider_id: { name: "provider", description: NATIVE_OPEN_HELP.provider },
    },
  },
});
