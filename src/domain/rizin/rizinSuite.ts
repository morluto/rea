import { constants as bufferConstants } from "node:buffer";
import { z } from "zod";
import { timerDurationMsSchema } from "../analysisResourceLimits.js";
import { localPathStringSchema } from "../localPath.js";
import { rejectUnpairedSurrogates } from "../stringPatterns.js";

export const DEFAULT_RIZIN_SUITE_TIMEOUT_MS = 120_000;
export const DEFAULT_RIZIN_SUITE_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_RIZIN_SUITE_OUTPUT_BYTES = Math.floor(
  (bufferConstants.MAX_STRING_LENGTH - 1024 * 1024) / (2 * 6),
);

const outputBytesSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_RIZIN_SUITE_OUTPUT_BYTES)
  .exactOptional()
  .describe(
    `Combined stdout/stderr byte budget before decoding (default ${String(DEFAULT_RIZIN_SUITE_OUTPUT_BYTES)}, range 1..${String(MAX_RIZIN_SUITE_OUTPUT_BYTES)}). Applies on the next call. Reaching it stops collection and requests process termination; completion remains unknown.`,
  );

const timeoutSchema = timerDurationMsSchema
  .exactOptional()
  .describe(
    "Wall-clock budget in milliseconds for the one-shot command (default 120000). Applies on the next call.",
  );

export const rizinSuiteExecutionFields = {
  command_timeout_ms: timeoutSchema,
  max_output_bytes: outputBytesSchema,
};

const hexAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]+$/u, "must be a hexadecimal address of the form 0x…");

const hexBytesSchema = rejectUnpairedSurrogates(
  z
    .string()
    .min(1)
    .max(4 * 1024 * 1024)
    .regex(
      /^(?:[0-9a-fA-F]{2})+$/u,
      "must be an even-length hexadecimal byte string",
    ),
  "Hex bytes must be well-formed Unicode.",
);

const nameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.+\-]*$/u,
    "must be a Rizin name: letters, digits, '_', '.', '+' or '-', starting with a letter or digit",
  );

const functionNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9_][A-Za-z0-9_.+\-]*$/u,
    "must be a Rizin function name: letters, digits, '_', '.', '+' or '-', starting with a letter, digit or '_'",
  );

export const RZ_BIN_OPERATIONS = [
  "file_info",
  "headers",
  "sections",
  "segments",
  "symbols",
  "imports",
  "exports",
  "relocations",
  "strings",
  "classes",
  "libraries",
  "entrypoints",
  "sub_binaries",
  "version_info",
  "all",
] as const;

export const rzBinInputSchema = z
  .object({
    path: localPathStringSchema.describe(
      "Local artifact to inspect with rz-bin.",
    ),
    operation: z
      .enum(RZ_BIN_OPERATIONS)
      .describe("rz-bin metadata view; all returns the aggregate view."),
    ...rizinSuiteExecutionFields,
  })
  .strict();
export type RzBinInput = z.output<typeof rzBinInputSchema>;

export const RZ_ASM_BITS = [4, 8, 16, 32, 64] as const;
export const RZ_ASM_OPERATIONS = ["disassemble", "assemble"] as const;

export const rzAsmInputSchema = z
  .object({
    operation: z
      .enum(RZ_ASM_OPERATIONS)
      .describe("Assemble text into bytes or disassemble hexadecimal bytes."),
    arch: nameSchema.describe(
      "Rizin asm.arch plugin name, such as x86 or arm; arm with bits 64 selects AArch64.",
    ),
    bits: z.literal(RZ_ASM_BITS).describe("Rizin asm.bits value."),
    cpu: nameSchema
      .exactOptional()
      .describe("Rizin asm.cpu value, such as cortexm."),
    endian: z
      .enum(["little", "big"])
      .default("little")
      .describe("Byte order passed to rz-asm."),
    syntax: z
      .enum(["intel", "att", "masm", "jz", "regnum"])
      .exactOptional()
      .describe("Rizin asm.syntax value."),
    address: hexAddressSchema
      .exactOptional()
      .describe("Address used for position-dependent assembly or disassembly."),
    input: rejectUnpairedSurrogates(
      z
        .string()
        .min(1)
        .max(1024 * 1024),
      "Assembly input must be well-formed Unicode.",
    ).describe(
      "Assembly source for assemble, or hexadecimal bytes for disassemble.",
    ),
    ...rizinSuiteExecutionFields,
  })
  .strict();
export type RzAsmInput = z.output<typeof rzAsmInputSchema>;

export const RZ_HASH_ALGORITHM = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._+-]+$/u, "must be a Rizin hash algorithm name");

export const RZ_HASH_OPERATIONS = [
  "hash",
  "block_hash",
  "string_hash",
] as const;

export const rzHashInputSchema = z
  .object({
    operation: z
      .enum(RZ_HASH_OPERATIONS)
      .describe("Hash operation; selects the input and hashing mode."),
    path: localPathStringSchema
      .exactOptional()
      .describe(
        "Local artifact to hash; required unless operation is string_hash.",
      ),
    algorithms: z
      .array(RZ_HASH_ALGORITHM)
      .min(1)
      .max(8)
      .describe("Hash algorithms passed to rz-hash -a, in order."),
    block_size: z
      .number()
      .int()
      .min(1)
      .max(1024 * 1024 * 1024)
      .exactOptional()
      .describe("Per-block byte count for block_hash."),
    string: rejectUnpairedSurrogates(
      z.string().min(1).max(4096),
      "Hash input must be well-formed Unicode.",
    )
      .exactOptional()
      .describe("UTF-8 string hashed by string_hash."),
    ...rizinSuiteExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.algorithms.some((algorithm) => algorithm.includes("luhn")) &&
      (value.operation !== "string_hash" || value.algorithms.length !== 1)
    )
      context.addIssue({
        code: "custom",
        path: ["algorithms"],
        message: "luhn supports exactly one string_hash algorithm",
      });
    if (value.operation === "string_hash") {
      if (value.string === undefined)
        context.addIssue({
          code: "custom",
          path: ["string"],
          message: "string is required for string_hash",
        });
      if (value.path !== undefined)
        context.addIssue({
          code: "custom",
          path: ["path"],
          message: "path is not used by string_hash",
        });
      if (value.block_size !== undefined)
        context.addIssue({
          code: "custom",
          path: ["block_size"],
          message: "block_size is only used by block_hash",
        });
      return;
    }
    if (value.path === undefined)
      context.addIssue({
        code: "custom",
        path: ["path"],
        message: "path is required for this operation",
      });
    if (value.string !== undefined)
      context.addIssue({
        code: "custom",
        path: ["string"],
        message: "string is only used by string_hash",
      });
    if (value.operation === "block_hash" && value.block_size === undefined)
      context.addIssue({
        code: "custom",
        path: ["block_size"],
        message: "block_size is required for block_hash",
      });
    if (value.operation !== "block_hash" && value.block_size !== undefined)
      context.addIssue({
        code: "custom",
        path: ["block_size"],
        message: "block_size is only used by block_hash",
      });
  });
export type RzHashInput = z.output<typeof rzHashInputSchema>;

export const RZ_FIND_OPERATIONS = [
  "string",
  "wide_string",
  "regex",
  "hex",
  "magic",
] as const;

const isHexDigit = (value: string): boolean => {
  const code = value.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
};

const isHexPattern = (pattern: string): boolean => {
  let index = 0;
  let sawPair = false;
  while (index < pattern.length) {
    const character = pattern[index]!;
    if (character === " ") {
      index += 1;
      continue;
    }
    if (character === ".") {
      if (pattern[index + 1] !== ".") return false;
      index += 2;
      sawPair = true;
      continue;
    }
    if (
      !isHexDigit(character) ||
      index + 1 >= pattern.length ||
      !isHexDigit(pattern[index + 1]!)
    )
      return false;
    index += 2;
    sawPair = true;
  }
  return sawPair;
};

export const rzFindInputSchema = z
  .object({
    path: localPathStringSchema.describe("Local artifact searched by rz-find."),
    operation: z
      .enum(RZ_FIND_OPERATIONS)
      .describe(
        "Search mode: literal string, wide string, hex pattern or magic signature.",
      ),
    pattern: rejectUnpairedSurrogates(
      z
        .string()
        .min(1)
        .max(16 * 1024),
      "Search pattern must be well-formed Unicode.",
    )
      .exactOptional()
      .describe("Pattern for string, wide_string, regex and hex searches."),
    from: hexAddressSchema
      .exactOptional()
      .describe("Optional start address for pattern searches."),
    to: hexAddressSchema
      .exactOptional()
      .describe("Optional end address for pattern searches."),
    alignment: z
      .number()
      .int()
      .min(1)
      .max(4096)
      .refine((value) => (value & (value - 1)) === 0, {
        message: "alignment must be a power of two",
      })
      .exactOptional()
      .describe(
        "Optional power-of-two alignment passed to rz-find for pattern searches.",
      ),
    ...rizinSuiteExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation === "magic") {
      if (value.pattern !== undefined)
        context.addIssue({
          code: "custom",
          path: ["pattern"],
          message: "magic search does not take a pattern",
        });
      for (const field of ["from", "to", "alignment"] as const)
        if (value[field] !== undefined)
          context.addIssue({
            code: "custom",
            path: [field],
            message: `${field} is only used by pattern searches`,
          });
      return;
    }
    if (value.pattern === undefined) {
      context.addIssue({
        code: "custom",
        path: ["pattern"],
        message: "pattern is required for this operation",
      });
      return;
    }
    if (value.operation === "regex")
      context.addIssue({
        code: "custom",
        path: ["operation"],
        message:
          "Rizin 0.9.1 rz-find regex mode returns no hits; use string or hex search instead",
      });
    if (value.operation === "hex" && !isHexPattern(value.pattern))
      context.addIssue({
        code: "custom",
        path: ["pattern"],
        message: "hex patterns accept hex digits, '..' wildcards and spaces",
      });
  });
export type RzFindInput = z.output<typeof rzFindInputSchema>;

export const RZ_DIFF_OPERATIONS = [
  "bytes",
  "lines",
  "functions",
  "classes",
  "command",
  "entries",
  "fields",
  "graphs",
  "imports",
  "libraries",
  "sections",
  "strings",
  "symbols",
] as const;

export const rzDiffInputSchema = z
  .object({
    operation: z
      .enum(RZ_DIFF_OPERATIONS)
      .describe("Comparison operation passed to rz-diff."),
    path_a: localPathStringSchema.describe("First local artifact to compare."),
    path_b: localPathStringSchema.describe("Second local artifact to compare."),
    analyze: z
      .boolean()
      .default(true)
      .describe("Whether rz-diff analyzes both artifacts before comparing."),
    command_a: z
      .string()
      .min(1)
      .max(16 * 1024)
      .exactOptional()
      .describe("First Rizin command for the command comparison."),
    command_b: z
      .string()
      .min(1)
      .max(16 * 1024)
      .exactOptional()
      .describe("Optional second Rizin command for the command comparison."),
    function_a: z
      .string()
      .min(1)
      .max(1024)
      .exactOptional()
      .describe("First function name or address for the graph comparison."),
    function_b: z
      .string()
      .min(1)
      .max(1024)
      .exactOptional()
      .describe(
        "Optional second function name or address for the graph comparison.",
      ),
    ...rizinSuiteExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation === "command" && value.command_a === undefined)
      context.addIssue({
        code: "custom",
        path: ["command_a"],
        message: "command_a is required for the command comparison",
      });
    if (value.operation !== "command") {
      for (const field of ["command_a", "command_b"] as const)
        if (value[field] !== undefined)
          context.addIssue({
            code: "custom",
            path: [field],
            message: `${field} is only used by the command comparison`,
          });
    }
    if (value.operation === "graphs" && value.function_a === undefined)
      context.addIssue({
        code: "custom",
        path: ["function_a"],
        message: "function_a is required for the graph comparison",
      });
    if (value.operation !== "graphs") {
      for (const field of ["function_a", "function_b"] as const)
        if (value[field] !== undefined)
          context.addIssue({
            code: "custom",
            path: [field],
            message: `${field} is only used by the graph comparison`,
          });
    }
  });
export type RzDiffInput = z.output<typeof rzDiffInputSchema>;

export const RZ_SIGN_OPERATIONS = [
  "inspect_flirt",
  "convert",
  "generate",
] as const;

export const rzSignInputSchema = z
  .object({
    operation: z
      .enum(RZ_SIGN_OPERATIONS)
      .describe("FLIRT operation: inspect, convert or generate a signature."),
    path: localPathStringSchema.describe(
      "FLIRT signature to inspect or convert, or binary to sign for generate.",
    ),
    output_path: localPathStringSchema
      .exactOptional()
      .describe(
        "Destination .pat file for convert, or .sig file for generate.",
      ),
    ...rizinSuiteExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation !== "inspect_flirt" && value.output_path === undefined)
      context.addIssue({
        code: "custom",
        path: ["output_path"],
        message: `output_path is required for ${value.operation}`,
      });
    if (value.operation === "inspect_flirt" && value.output_path !== undefined)
      context.addIssue({
        code: "custom",
        path: ["output_path"],
        message: "output_path is only used by convert or generate",
      });
  });
export type RzSignInput = z.output<typeof rzSignInputSchema>;

export const RZ_AX_MODES = [
  "integer",
  "raw_to_hex",
  "hex_to_raw",
  "base64_encode",
  "base64_decode",
  "ascii_table",
  "units",
] as const;

export const rzAxInputSchema = z
  .object({
    mode: z.enum(RZ_AX_MODES).describe("rz-ax conversion mode."),
    value: rejectUnpairedSurrogates(
      z.string().max(64 * 1024),
      "rz-ax input must be well-formed Unicode.",
    )
      .exactOptional()
      .describe(
        "Input value; ascii_table ignores it. Values for hex_to_raw, base64_encode, base64_decode and units cannot begin with '-' or '=' because rz-ax parses those prefixes as options or radix control.",
      ),
    base: z
      .number()
      .int()
      .min(2)
      .max(16)
      .exactOptional()
      .describe(
        "Output radix; Rizin 0.9.1 supports only 2, 3, 8, 10 or 16. The input value is parsed in its own notation, not converted from this base.",
      ),
    ...rizinSuiteExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.mode !== "ascii_table" && value.value === undefined)
      context.addIssue({
        code: "custom",
        path: ["value"],
        message: "value is required for this mode",
      });
    if (value.mode !== "integer" && value.base !== undefined)
      context.addIssue({
        code: "custom",
        path: ["base"],
        message: "base is only used by integer",
      });
    if (value.base !== undefined && ![2, 3, 8, 10, 16].includes(value.base))
      context.addIssue({
        code: "custom",
        path: ["base"],
        message: "base must be 2, 3, 8, 10 or 16",
      });
    if (
      (value.value?.startsWith("-") || value.value?.startsWith("=")) &&
      (value.mode === "hex_to_raw" ||
        value.mode === "base64_encode" ||
        value.mode === "base64_decode" ||
        value.mode === "units")
    )
      context.addIssue({
        code: "custom",
        path: ["value"],
        message: "value cannot begin with '-' or '=' for this mode",
      });
  });
export type RzAxInput = z.output<typeof rzAxInputSchema>;

export const RZ_GG_FORMATS = ["c", "python", "javascript"] as const;

export const rzGgInputSchema = z
  .object({
    assembly_path: localPathStringSchema
      .exactOptional()
      .describe(
        "Assembly source file assembled by rz-gg; Rizin 0.9.1 only reads .s and .asm suffixes as assembly.",
      ),
    hex: hexBytesSchema
      .exactOptional()
      .describe("Pre-assembled hexadecimal shellcode."),
    arch: nameSchema.describe("Target architecture name passed to rz-gg."),
    bits: z.literal(RZ_ASM_BITS).describe("Target bit width passed to rz-gg."),
    os: z
      .enum(["linux", "bsd", "osx", "w32"])
      .exactOptional()
      .describe("Target operating system profile passed to rz-gg."),
    output_format: z
      .enum(RZ_GG_FORMATS)
      .exactOptional()
      .describe("Output format; omit for hexadecimal shellcode text."),
    ...rizinSuiteExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.assembly_path === undefined) === (value.hex === undefined))
      context.addIssue({
        code: "custom",
        path: ["assembly_path"],
        message: "exactly one of assembly or hex is required",
      });
    if (
      value.assembly_path !== undefined &&
      !value.assembly_path.endsWith(".s") &&
      !value.assembly_path.endsWith(".asm")
    )
      context.addIssue({
        code: "custom",
        path: ["assembly_path"],
        message: "assembly_path must use the .s or .asm suffix",
      });
  });
export type RzGgInput = z.output<typeof rzGgInputSchema>;

export const rzRunInputSchema = z
  .object({
    directives: z
      .array(
        rejectUnpairedSurrogates(
          z
            .string()
            .min(1)
            .max(16 * 1024)
            .regex(/^[A-Za-z0-9_.-]+=.*$/su, "must be key=value"),
          "rz-run directives must be well-formed Unicode.",
        ),
      )
      .max(64)
      .default([])
      .describe("rz-run profile directives, such as program=/bin/echo."),
    program: localPathStringSchema
      .exactOptional()
      .describe(
        "Program name or path selected via rz-run's program directive; a bare name is resolved through PATH. Omitted when directives define program.",
      ),
    arguments: z
      .array(
        rejectUnpairedSurrogates(
          z.string().max(16 * 1024),
          "Program arguments must be well-formed Unicode.",
        ),
      )
      .max(256)
      .default([])
      .describe(
        "Program arguments passed to rz-run after the program directive; requires program.",
      ),
    ...rizinSuiteExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.directives.length === 0 && value.program === undefined)
      context.addIssue({
        code: "custom",
        path: ["directives"],
        message: "directives or program is required",
      });
    if (value.program === undefined && value.arguments.length > 0)
      context.addIssue({
        code: "custom",
        path: ["arguments"],
        message: "arguments requires program",
      });
  });
export type RzRunInput = z.output<typeof rzRunInputSchema>;

export const RZ_AR_OPERATIONS = ["list", "extract"] as const;

export const rzArInputSchema = z
  .object({
    operation: z
      .enum(RZ_AR_OPERATIONS)
      .describe("Archive operation: list members or extract them."),
    path: localPathStringSchema.describe(
      "Local archive inspected or extracted by rz-ar.",
    ),
    members: z
      .array(
        rejectUnpairedSurrogates(
          z.string().min(1).max(1024),
          "Archive member names must be well-formed Unicode.",
        ),
      )
      .max(256)
      .default([])
      .describe(
        "Optional member names to list or extract; empty selects the whole archive.",
      ),
    output_dir: localPathStringSchema
      .exactOptional()
      .describe("Existing destination directory for extract."),
    ...rizinSuiteExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation === "extract" && value.output_dir === undefined)
      context.addIssue({
        code: "custom",
        path: ["output_dir"],
        message: "output_dir is required for extract",
      });
    if (value.operation !== "extract" && value.output_dir !== undefined)
      context.addIssue({
        code: "custom",
        path: ["output_dir"],
        message: "output_dir is only used by extract",
      });
  });
export type RzArInput = z.output<typeof rzArInputSchema>;

export const RIZIN_INSPECT_OPERATIONS = [
  "file_info",
  "sections",
  "segments",
  "symbols",
  "imports",
  "exports",
  "relocations",
  "strings",
  "classes",
  "libraries",
  "entrypoints",
  "hashes",
] as const;

export const rizinInspectInputSchema = z
  .object({
    path: localPathStringSchema.describe(
      "Local artifact inspected with rizin.",
    ),
    operation: z
      .enum(RIZIN_INSPECT_OPERATIONS)
      .describe("Rizin metadata view returned for the artifact."),
    ...rizinSuiteExecutionFields,
  })
  .strict();
export type RizinInspectInput = z.output<typeof rizinInspectInputSchema>;

export const rizinFunctionInputSchema = z
  .object({
    path: localPathStringSchema.describe(
      "Local artifact containing the analyzed function.",
    ),
    function: functionNameSchema.describe(
      "Function name or hexadecimal address selecting the analyzed function.",
    ),
    ...rizinSuiteExecutionFields,
  })
  .strict();
export type RizinFunctionInput = z.output<typeof rizinFunctionInputSchema>;

export type RizinSuiteRequest =
  | { readonly tool: "rz-bin"; readonly input: RzBinInput }
  | { readonly tool: "rz-asm"; readonly input: RzAsmInput }
  | { readonly tool: "rz-hash"; readonly input: RzHashInput }
  | { readonly tool: "rz-find"; readonly input: RzFindInput }
  | { readonly tool: "rz-diff"; readonly input: RzDiffInput }
  | { readonly tool: "rz-sign"; readonly input: RzSignInput }
  | { readonly tool: "rz-ax"; readonly input: RzAxInput }
  | { readonly tool: "rz-gg"; readonly input: RzGgInput }
  | { readonly tool: "rz-run"; readonly input: RzRunInput }
  | { readonly tool: "rz-ar"; readonly input: RzArInput }
  | { readonly tool: "rizin"; readonly input: RizinInspectInput }
  | { readonly tool: "rizin-function"; readonly input: RizinFunctionInput };

export type RizinSuiteTool = RizinSuiteRequest["tool"];
