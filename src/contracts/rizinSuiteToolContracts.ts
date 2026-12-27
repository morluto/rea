import { commandObservationSchema } from "../domain/commandObservation.js";
import {
  rizinFunctionInputSchema,
  rizinInspectInputSchema,
  rzArInputSchema,
  rzAsmInputSchema,
  rzAxInputSchema,
  rzBinInputSchema,
  rzDiffInputSchema,
  rzFindInputSchema,
  rzGgInputSchema,
  rzHashInputSchema,
  rzRunInputSchema,
  rzSignInputSchema,
} from "../domain/rizin/rizinSuite.js";
import type { ToolContract } from "./toolContractTypes.js";
import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";
import { toolContractMetadata, toolEffects } from "./toolEffects.js";

const suiteEffects = toolEffects({
  mutatesSession: true,
  launchesProcess: true,
});

const diffEffects = toolEffects({
  mutatesTarget: true,
  mutatesSession: true,
  writesFilesystem: true,
  launchesProcess: true,
  accessesNetwork: true,
  mayDiscardData: true,
  executesForeignCode: true,
  idempotent: false,
});

const timeoutDescription =
  "command_timeout_ms bounds the call (default 120000) and max_output_bytes bounds combined output (default 16 MiB); both apply on the next call without restart, and output-limit termination leaves completion unknown.";

export const RIZIN_SUITE_TOOL_CONTRACTS = [
  {
    name: "inspect_with_rz_bin",
    cli: true,
    ...toolContractMetadata("inspect_with_rz_bin", suiteEffects),
    kind: "native-provider",
    description: `Read rz-bin metadata for a local artifact. operation selects the rz-bin view; all returns the aggregate view. Output is the tool's authoritative stdout: metadata views are JSON except headers and all, which are text because this rizin release aborts on their JSON output; version information is text, and malformed or truncated output remains visible with its raw text and completion status. ${timeoutDescription}`,
    inputSchema: rzBinInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "List ELF sections",
        input: { path: "/tmp/program", operation: "sections" },
      },
    ],
  },
  {
    name: "execute_rz_asm",
    cli: true,
    ...toolContractMetadata("execute_rz_asm", suiteEffects),
    kind: "native-provider",
    description: `Assemble or disassemble with caller-selected rz-asm architecture, bits, CPU, endianness and syntax. The input is assembly text for assemble and hexadecimal bytes for disassemble; the output is rz-asm's authoritative stdout. ${timeoutDescription}`,
    inputSchema: rzAsmInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Disassemble x86 bytes",
        input: {
          operation: "disassemble",
          arch: "x86",
          bits: 64,
          input: "554889e5",
        },
      },
    ],
  },
  {
    name: "execute_rz_hash",
    cli: true,
    ...toolContractMetadata("execute_rz_hash", suiteEffects),
    kind: "native-provider",
    description: `Hash a local artifact, a block sequence or a string with caller-selected rz-hash algorithms. Output is rz-hash's JSON on stdout, including its per-algorithm fields; REA does not recompute or normalize the digests. string is only used by string_hash. ${timeoutDescription}`,
    inputSchema: rzHashInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Hash a file with SHA-256",
        input: {
          path: "/tmp/program",
          operation: "hash",
          algorithms: ["sha256"],
        },
      },
    ],
  },
  {
    name: "inspect_with_rz_find",
    cli: true,
    ...toolContractMetadata("inspect_with_rz_find", suiteEffects),
    kind: "native-provider",
    description: `Search a local artifact with rz-find for a string, wide string, hexadecimal byte pattern or magic signature. Rizin 0.9.1's rz-find regex mode returns no hits, so regex requests are rejected; use string or hex search. from/to and alignment are passed to rz-find unchanged for pattern searches; magic signatures take no pattern or range. Hits are authoritative stdout, not a REA-normalized address list. ${timeoutDescription}`,
    inputSchema: rzFindInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Find a literal string",
        input: {
          path: "/tmp/program",
          operation: "string",
          pattern: "usage:",
        },
      },
    ],
  },
  {
    name: "compare_with_rz_diff",
    cli: true,
    ...toolContractMetadata("compare_with_rz_diff", diffEffects),
    kind: "native-provider",
    description: `Compare two local artifacts with rz-diff by bytes, lines, functions, classes, commands, entries, fields, graphs, imports, libraries, sections, strings or symbols. analyze runs rz-diff's own -B analysis. The comparison is authoritative stdout: most modes are JSON and graphs is Graphviz DOT; REA does not merge it with Evidence from either artifact's earlier analyses. command_a is only used by the command comparison. command_b is only used by the command comparison. function_a is only used by the graph comparison. function_b is only used by the graph comparison. ${timeoutDescription}`,
    inputSchema: rzDiffInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Compare function lists",
        input: {
          operation: "functions",
          path_a: "/tmp/old/program",
          path_b: "/tmp/new/program",
        },
      },
    ],
  },
  {
    name: "inspect_with_rz_sign",
    cli: true,
    ...toolContractMetadata("inspect_with_rz_sign", {
      ...suiteEffects,
      writesFilesystem: true,
      mayDiscardData: true,
    }),
    kind: "native-provider",
    description: `Inspect a FLIRT signature with rz-sign -d, convert it to .pat with -c, or generate a .sig from a binary with -o; output_path selects the convert or generate destination. output_path is only used by convert or generate. Conversion and generation write output_path; the evidence covers the command output but does not digest the written signature. ${timeoutDescription}`,
    inputSchema: rzSignInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Dump a FLIRT signature",
        input: { operation: "inspect_flirt", path: "/tmp/library.sig" },
      },
    ],
  },
  {
    name: "convert_with_rz_ax",
    cli: true,
    ...toolContractMetadata("convert_with_rz_ax", suiteEffects),
    kind: "native-provider",
    description: `Convert numbers, raw bytes, hexadecimal bytes, base64 or units with rz-ax. mode selects one rz-ax operation; value is passed as one argument. The converted text is authoritative stdout. ${timeoutDescription}`,
    inputSchema: rzAxInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Convert hexadecimal to decimal",
        input: { mode: "integer", value: "0x10" },
      },
    ],
  },
  {
    name: "generate_with_rz_gg",
    cli: true,
    ...toolContractMetadata("generate_with_rz_gg", suiteEffects),
    kind: "native-provider",
    description: `Generate shellcode with rz-gg from an assembly source file or pre-assembled hexadecimal bytes. assembly_path must use the .s or .asm suffix. exactly one of assembly or hex is required. Omit output_format for hexadecimal shellcode text, or select C, Python or JavaScript output. ${timeoutDescription}`,
    inputSchema: rzGgInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Assemble x86 shellcode",
        input: {
          assembly_path: "/tmp/shellcode.asm",
          arch: "x86",
          bits: 32,
        },
      },
    ],
  },
  {
    name: "run_with_rz_run",
    cli: true,
    ...toolContractMetadata("run_with_rz_run", {
      mutatesTarget: true,
      mutatesSession: true,
      writesFilesystem: true,
      launchesProcess: true,
      accessesNetwork: true,
      changesUiState: false,
      mayDiscardData: true,
      executesForeignCode: true,
      mutatesDevice: false,
      idempotent: false,
    }),
    kind: "native-provider",
    description:
      "Run a caller-selected program under rz-run with its profile directives. This executes the program's code, which may write files, access the network, change the target environment or discard data; only captured stdout/stderr is Evidence. The command is not sandboxed and is not idempotent. " +
      timeoutDescription,
    inputSchema: rzRunInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Run a program with rz-run directives",
        input: {
          directives: ["program=/bin/echo"],
          program: "/bin/echo",
          arguments: ["hello"],
        },
      },
    ],
  },
  {
    name: "archive_with_rz_ar",
    cli: true,
    ...toolContractMetadata("archive_with_rz_ar", {
      ...suiteEffects,
      writesFilesystem: true,
      mayDiscardData: true,
    }),
    kind: "native-provider",
    description: `List or extract members of an ar archive with rz-ar. members selects members for either mode; empty selects the whole archive. extract requires an existing output_dir and writes the selected members there; listing is read-only. output_dir is only used by extract. Archive format compatibility and extraction results are reported as rz-ar stdout/stderr, not normalized by REA. ${timeoutDescription}`,
    inputSchema: rzArInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "List archive members",
        input: { operation: "list", path: "/tmp/library.a" },
      },
    ],
  },
  {
    name: "inspect_with_rizin",
    cli: true,
    ...toolContractMetadata("inspect_with_rizin", suiteEffects),
    kind: "native-provider",
    description: `Read one structured Rizin metadata view from a local artifact. operation selects file info, sections, segments, symbols, imports, exports, relocations, strings, classes, libraries, entrypoints or file hashes. The output is Rizin's JSON on stdout. ${timeoutDescription}`,
    inputSchema: rizinInspectInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Read Rizin file info",
        input: { path: "/tmp/program", operation: "file_info" },
      },
    ],
  },
  {
    name: "analyze_function_with_rizin",
    cli: true,
    ...toolContractMetadata("analyze_function_with_rizin", suiteEffects),
    kind: "native-provider",
    description: `Run Rizin analysis (aaa) on a local artifact and return the selected function's info, disassembly, call references and data references as consecutive JSON documents on stdout. function accepts a Rizin function name or address. Rizin 0.9.1 has no pseudo-code command, so this tool returns disassembly only. ${timeoutDescription}`,
    inputSchema: rizinFunctionInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Analyze main",
        input: { path: "/tmp/program", function: "main" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
