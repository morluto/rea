import { timerDurationMsSchema } from "./analysisResourceLimits.js";
import type { AnalysisControlLimit } from "./analysisSettings.js";
import { z } from "zod";
import { constants as bufferConstants } from "node:buffer";
import { commandEvidenceDetailSchema } from "./commandObservation.js";
import type { EvidenceProvider } from "./evidence.js";
import { localPathStringSchema } from "./localPath.js";
import { RAW_BINARY_ENTRY_POINT } from "./rawBinary.js";
import { rejectUnpairedSurrogates } from "./stringPatterns.js";

export const DEFAULT_REVERSE_COMMAND_TIMEOUT_MS = 120_000;

export const VERSION_BANNER_TEXT_BYTES = 2_048;

export const DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_REVERSE_COMMAND_OUTPUT_BYTES = Math.floor(
  (bufferConstants.MAX_STRING_LENGTH - 1024 * 1024) / (2 * 6),
);
export const reverseCommandOutputLimit = (
  bytes: number,
): AnalysisControlLimit => ({
  control_kind: "parameter",
  parameter: "max_output_bytes",
  effective_value: bytes,
  unit: "bytes",
  minimum: 1,
  maximum: MAX_REVERSE_COMMAND_OUTPUT_BYTES,
  default_value: DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES,
  applies_at: "next_call",
});
const reverseCommandOutputBytesSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_REVERSE_COMMAND_OUTPUT_BYTES)
  .exactOptional()
  .describe(
    `Combined stdout/stderr byte budget before decoding (default ${String(DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES)}, range 1..${String(MAX_REVERSE_COMMAND_OUTPUT_BYTES)}). Applies on the next call without restarting REA. The maximum reserves JSON-escaping space for both Evidence mirrors under Node's single-string ceiling. Reaching it stops collection and requests provider termination; completion remains unknown. Confirm effects and cleanup before repeating a command. Does not raise the MCP client's receive buffer.`,
  );

const reverseCommandTimeoutSchema = timerDurationMsSchema
  .exactOptional()
  .describe(
    "Wall-clock budget in milliseconds shared by the whole call: target preflight (stat and digest), helper identification, and the command itself each get what remains of it (default 120000 for the whole call). Omitted means 120000. A small budget may leave the command only what preflight did not spend; a call that returns provider_timeout may need a larger budget. Applies on the next call. Output admission is separately controlled by max_output_bytes; does not raise Ghidra or Hopper startup deadlines or debugger session deadlines.",
  );

const reverseFunctionDossierTimeoutSchema = timerDurationMsSchema
  .exactOptional()
  .describe(
    "Wall-clock budget in milliseconds each phase of the function analysis gets separately: the target preflight digest, every session command that builds the dossier, and the post-analysis identity recheck (default 120000 each). Omitted means 120000. Applies on the next call. Does not raise Ghidra or Hopper startup deadlines or debugger session deadlines.",
  );

const commandExecutionFields = {
  command_timeout_ms: reverseCommandTimeoutSchema,
  max_output_bytes: reverseCommandOutputBytesSchema,
};

export const OBJDUMP_ARTIFACT_OPERATIONS = [
  "file_headers",
  "section_headers",
  "symbols",
  "relocations",
  "dwarf",
  "disassemble",
  "disassemble_all",
] as const;

const objdumpArtifactInputSchema = z
  .object({
    path: localPathStringSchema,
    operation: z.enum(OBJDUMP_ARTIFACT_OPERATIONS).exclude(["disassemble"]),
    follow_debug_links: z.boolean().default(false),
    ...commandExecutionFields,
  })
  .strict();

const objdumpDisassemblyInputSchema = objdumpArtifactInputSchema.extend({
  operation: z.literal("disassemble"),
  symbol: rejectUnpairedSurrogates(
    z
      .string()
      .min(1)
      .regex(/^[^\x00]*$/u),
    "Symbol must be well-formed Unicode.",
  )
    .describe(
      "Native symbol to disassemble, expressed as well-formed Unicode. Matching and symbol boundaries follow the selected executable; omitted means all code sections.",
    )
    .optional(),
});

const objdumpArchitecturesInputSchema = z.strictObject({
  operation: z.literal("architectures"),
  ...commandExecutionFields,
});

export const objdumpInputSchema = z.discriminatedUnion("operation", [
  objdumpArtifactInputSchema.extend({ detail: commandEvidenceDetailSchema }),
  objdumpDisassemblyInputSchema.extend({ detail: commandEvidenceDetailSchema }),
  objdumpArchitecturesInputSchema.extend({
    detail: commandEvidenceDetailSchema,
  }),
]);

const rizinNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.+\-]*$/u,
    "must be a Rizin name: letters, digits, '_', '.', '+' or '-', starting with a letter or digit",
  );

const RIZIN_ASM_BITS = [4, 8, 16, 32, 64] as const;

export const rizinInputSchema = z
  .object({
    path: localPathStringSchema,
    command: z
      .string()
      .min(1)
      .refine(
        (value) => !/[\r\n\u0000]/u.test(value),
        "A single command line is required",
      ),
    asm_arch: rizinNameSchema
      .exactOptional()
      .describe(
        "Rizin arch plugin, passed as -a, such as arm. Plugins differ between builds; e asm.arch=? lists them.",
      ),
    asm_bits: z
      .literal(RIZIN_ASM_BITS)
      .exactOptional()
      .describe(
        "Rizin asm.bits, passed as -b: 4, 8, 16, 32 or 64, such as 16 for Thumb. Omitted, Rizin's default applies.",
      ),
    asm_cpu: rizinNameSchema
      .exactOptional()
      .describe(
        "Rizin asm.cpu, passed as -e asm.cpu=, such as cortexm; e asm.cpu=? lists those of the selected arch.",
      ),
    base_address: z
      .string()
      .regex(RAW_BINARY_ENTRY_POINT, {
        message: "base_address must be a hexadecimal address of the form 0x…",
      })
      .exactOptional()
      .describe(
        "Address of file offset 0. REA passes -n and -m, so Rizin maps the file there as a raw image, reads no format headers, and keeps its default decoder unless asm_arch and asm_bits select one.",
      ),
    ...commandExecutionFields,
  })
  .strict();

export const radare2InputSchema = z
  .object({
    path: localPathStringSchema,
    command: z
      .string()
      .min(1)
      .regex(/^[^\r\n\u0000]+$/u, "A single command line is required"),
    ...commandExecutionFields,
  })
  .strict();

export const radiff2InputSchema = z
  .object({
    path_a: localPathStringSchema,
    path_b: localPathStringSchema,
    operation: z.enum(["functions", "bytes"]),
    ...commandExecutionFields,
  })
  .strict();

export const RABIN2_ARTIFACT_OPERATIONS = [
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
  "resources",
  "sub_binaries",
  "version_info",
  "all",
] as const;

export const rabin2InputSchema = z
  .object({
    path: localPathStringSchema,
    operation: z.enum(RABIN2_ARTIFACT_OPERATIONS),
    ...commandExecutionFields,
  })
  .strict();

const rafind2RegexPatternIssue = (pattern: string): string | undefined => {
  const delimited = /^\/(.+)\/([A-Za-z]*)$/su.exec(pattern);
  if (delimited === null)
    return "regex pattern must have the documented /pattern/flags form";
  const [, body = "", flags = ""] = delimited;
  if (flags !== "" && flags !== "i")
    return "rafind2 supports only the i flag; use /pattern/ or /pattern/i";
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === "/" && body[index - 1] !== "\\")
      return "escape the / inside the regex body (\\/) or choose a body without it";
  }
  if (body.endsWith("\\"))
    return "the regex body must not end with a backslash; rafind2 would not find its closing delimiter";
  const bodyBytes = Buffer.byteLength(body, "utf8");
  if (bodyBytes > 128)
    return `rafind2 accepts a regex body of at most 128 bytes; this one encodes to ${String(bodyBytes)}`;
  return undefined;
};

const rafind2HexPatternIssue = (pattern: string): string | undefined => {
  if (pattern.startsWith("0X"))
    return `hex keyword accepts only a lowercase 0x prefix; got ${JSON.stringify(pattern)}`;
  const body = pattern.startsWith("0x") ? pattern.slice(2) : pattern;
  for (const character of body)
    if (character !== " " && !/[0-9a-fA-F.]/u.test(character))
      return `hex keyword accepts hex digits, "." nibble masks, and space-separated bytes; got ${JSON.stringify(pattern)}`;
  const nibbles = body.replaceAll(" ", "").length;
  if (nibbles < 2)
    return `hex keyword needs at least one full byte of hex digits or masks; got ${JSON.stringify(pattern)}`;
  if (nibbles % 2 !== 0)
    return `hex keyword spells a trailing half-byte rafind2 would drop; got ${JSON.stringify(pattern)}`;
  return undefined;
};

export const RAFIND2_SEARCH_OPERATIONS = [
  "string",
  "wide_string",
  "regex",
  "hex",
  "magic",
] as const;

export const rafind2InputSchema = z
  .object({
    path: localPathStringSchema,
    operation: z.enum(RAFIND2_SEARCH_OPERATIONS),
    pattern: z
      .string()
      .min(1)
      .regex(/^[^\r\n\u0000]+$/u, "A single-line search pattern is required")
      .exactOptional()
      .describe(
        "Search keyword: text for string/wide_string, /pattern/flags for regex, hex bytes with optional '.' nibble masks for hex. Omitted only for magic.",
      ),
    from: z
      .string()
      .regex(RAW_BINARY_ENTRY_POINT, {
        message: "from must be a hexadecimal address of the form 0x…",
      })
      .exactOptional()
      .describe("Start searching from this address, passed as -f."),
    to: z
      .string()
      .regex(RAW_BINARY_ENTRY_POINT, {
        message: "to must be a hexadecimal address of the form 0x…",
      })
      .exactOptional()
      .describe("Stop searching at this address, passed as -t."),
    alignment: z
      .number()
      .int()
      .min(1)
      .max(2147483647)
      .exactOptional()
      .describe("Only accept hits aligned to this boundary, passed as -a."),
    ...commandExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    const stopValue =
      value.to === undefined
        ? undefined
        : Number.parseInt(value.to.slice(2), 16);
    if (value.to !== undefined && !Number.isNaN(stopValue) && stopValue === 0)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to"],
        message:
          "to must name a nonzero stop address; rafind2 treats 0x0 as unset and searches without the requested bound",
      });
    if (value.operation !== "magic" && value.pattern === undefined)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pattern"],
        message: "pattern is required except for the magic operation",
      });
    if (value.operation === "magic" && value.pattern !== undefined)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pattern"],
        message: "magic takes no pattern",
      });
    if (value.operation === "regex" && value.pattern !== undefined) {
      const issue = rafind2RegexPatternIssue(value.pattern);
      if (issue !== undefined)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pattern"],
          message: issue,
        });
    }
    if (value.operation === "hex" && value.pattern !== undefined) {
      const issue = rafind2HexPatternIssue(value.pattern);
      if (issue !== undefined)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pattern"],
          message: issue,
        });
    }
  });

export const RAHASH2_OPERATIONS = [
  "hash",
  "block_hash",
  "string_hash",
] as const;

export const rahash2InputSchema = z
  .object({
    operation: z.enum(RAHASH2_OPERATIONS),
    path: localPathStringSchema
      .exactOptional()
      .describe("Local file to hash; required for hash and block_hash."),
    algorithms: z
      .array(z.string().regex(/^[a-z0-9]+$/u, "must be an algorithm name"))
      .min(1)
      .max(8)
      .exactOptional()
      .describe("Algorithms to run, passed as -a; omitted means sha256."),
    block_size: z
      .number()
      .int()
      .min(1)
      .max(1073741824)
      .exactOptional()
      .describe("Block size in bytes for block_hash, passed as -b."),
    input: z
      .string()
      .min(1)
      .max(4096)
      .regex(/^[^\u0000]*$/u, "String input must be NUL-free.")
      .exactOptional()
      .describe("String to hash for string_hash, passed as -s."),
    ...commandExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation === "string_hash") {
      if (value.input === undefined)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["input"],
          message: "input is required for string_hash",
        });
      else if (new TextEncoder().encode(value.input).length * 4 > 30_000)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["input"],
          message:
            "encoded string_hash input exceeds the Windows command-line budget; use a shorter input.",
        });
      if (value.path !== undefined)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["path"],
          message: "path is not accepted for string_hash",
        });
      if (value.block_size !== undefined)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["block_size"],
          message: "block_size is only accepted for block_hash",
        });
      return;
    }
    if (value.path === undefined)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["path"],
        message: "path is required for hash and block_hash",
      });
    if (value.input !== undefined)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["input"],
        message: "input is not accepted for hash and block_hash",
      });
    if (value.operation === "block_hash" && value.block_size === undefined)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["block_size"],
        message: "block_size is required for block_hash",
      });
    if (value.operation !== "block_hash" && value.block_size !== undefined)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["block_size"],
        message: "block_size is only accepted for block_hash",
      });
  });

export const RADARE2_PROCEDURE_SELECTOR =
  /^(?!.{0,2}:)(?!.*(?<!:):(?!:))(?:0x[0-9a-fA-F]+|[A-Za-z0-9_.:\-]+)$/u;

export const RADARE2_INSPECT_OPERATIONS = [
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

export const radare2InspectInputSchema = z
  .object({
    path: localPathStringSchema,
    operation: z.enum(RADARE2_INSPECT_OPERATIONS),
    ...commandExecutionFields,
  })
  .strict();

export const radare2FunctionInputSchema = z
  .object({
    path: localPathStringSchema,
    function: z
      .string()
      .min(1)
      .regex(
        RADARE2_PROCEDURE_SELECTOR,
        "A function name or hexadecimal address without command characters is required",
      )
      .describe(
        "Function name or hexadecimal address; passed to radare2 after '@'.",
      ),
    command_timeout_ms: reverseFunctionDossierTimeoutSchema,
  })
  .strict();

export const RASIGN2_OPERATIONS = ["list_signatures", "inspect_flirt"] as const;

export const rasign2InputSchema = z
  .object({
    operation: z.enum(RASIGN2_OPERATIONS),
    path: localPathStringSchema.describe(
      "Local artifact whose signatures are listed, or the FLIRT .sig file to inspect.",
    ),
    ...commandExecutionFields,
  })
  .strict();

const rasm2NameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.+\-]*$/u,
    "must be an architecture plugin name: letters, digits, '_', '.', '+' or '-', starting with a letter or digit",
  );

export const rasm2InputSchema = z
  .object({
    operation: z.enum(["disassemble", "assemble"]),
    input: z
      .string()
      .min(1)
      .regex(
        /^[^\r\n\u0000]+$/u,
        "A single line of hex bytes (disassemble) or assembly (assemble) is required",
      )
      .refine((value) => !value.startsWith("-"), {
        message:
          "input must not begin with '-' (rasm2 would parse it as an option)",
      }),
    arch: rasm2NameSchema
      .exactOptional()
      .describe("rasm2 architecture plugin, passed as -a, such as arm or x86."),
    bits: z
      .literal([8, 16, 32, 64])
      .exactOptional()
      .describe("rasm2 register size, passed as -b: 8, 16, 32 or 64."),
    cpu: rasm2NameSchema
      .exactOptional()
      .describe("rasm2 CPU, passed as -c, such as armv8 or cortexm."),
    endian: z
      .enum(["little", "big"])
      .exactOptional()
      .describe("Byte order; big passes -e, omitted means rasm2's default."),
    syntax: z
      .enum(["intel", "att"])
      .exactOptional()
      .describe("Assembly syntax, passed as -S."),
    address: z
      .string()
      .regex(RAW_BINARY_ENTRY_POINT, {
        message: "address must be a hexadecimal address of the form 0x…",
      })
      .exactOptional()
      .describe("Initial seek address, passed as -s."),
    ...commandExecutionFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation === "assemble" && /\.incbin\b/iu.test(value.input))
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["input"],
        message:
          "input must not use .incbin: execute_rasm2 reads no files, so pass the bytes inline instead",
      });
  });

export type ObjdumpSelection =
  | z.input<typeof objdumpArtifactInputSchema>
  | z.input<typeof objdumpDisassemblyInputSchema>
  | z.input<typeof objdumpArchitecturesInputSchema>;
export type RizinInput = z.output<typeof rizinInputSchema>;
export type Radare2Input = z.output<typeof radare2InputSchema>;
export type Radiff2Input = z.output<typeof radiff2InputSchema>;
export type Rabin2Input = z.output<typeof rabin2InputSchema>;
export type Rasm2Input = z.output<typeof rasm2InputSchema>;
export type Rafind2Input = z.output<typeof rafind2InputSchema>;
export type Rahash2Input = z.output<typeof rahash2InputSchema>;
export type Rasign2Input = z.output<typeof rasign2InputSchema>;
export type Radare2InspectInput = z.output<typeof radare2InspectInputSchema>;
export type Radare2FunctionInput = z.output<typeof radare2FunctionInputSchema>;

export const radare2FunctionAnalysisSchema = z.object({
  provider: z.object({
    id: z.string(),
    name: z.string(),
    version: z.string().nullable(),
  }),
  function: z.string(),
  disassembly: z.unknown(),
  call_graph: z.unknown(),
  xrefs: z.unknown(),
  pseudo_code: z.string(),
  command_records: z.array(
    z.object({
      view: z.string(),
      command: z.string(),
      completed: z.boolean(),
      command_error: z.boolean(),
      output: z.string(),
      output_truncated: z.boolean(),
      output_invalid_utf8: z.boolean(),
      logs: z.array(
        z.object({
          type: z.string(),
          origin: z.string().optional(),
          message: z.string(),
        }),
      ),
    }),
  ),
  limitations: z.array(z.string()),
});

export interface ProviderToolIdentification {
  readonly identity: EvidenceProvider;
  readonly limitations: readonly string[];
  readonly arguments?: readonly string[];
}

export interface ProviderUnidentifiedRefusal {
  readonly reason: string;
  readonly userMessage: string;
  readonly remediationAction: string;
}

export interface ProviderVersionProbe {
  readonly arguments: readonly string[];
  readonly identify: (
    banner: string,
    commandArguments: readonly string[],
  ) => ProviderToolIdentification | undefined;
  readonly assumedIdentity: string;
  readonly requiresIdentification?: (
    commandArguments: readonly string[],
  ) => ProviderUnidentifiedRefusal | undefined;
}
