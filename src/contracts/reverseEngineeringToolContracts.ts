import { commandObservationSchema } from "../domain/commandObservation.js";
import { objdumpSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/objdumpSummarySchema.js";

import {
  objdumpInputSchema,
  radare2FunctionAnalysisSchema,
  radare2FunctionInputSchema,
  radare2InspectInputSchema,
  radare2InputSchema,
  radiff2InputSchema,
  rabin2InputSchema,
  rafind2InputSchema,
  rahash2InputSchema,
  rasign2InputSchema,
  rasm2InputSchema,
  rizinInputSchema,
} from "../domain/reverseEngineering.js";
import type { ToolContract } from "./toolContractTypes.js";
import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";
import { analysisDetailOutputSchemaOf } from "./analysisDetail.js";
import { toolContractMetadata, toolEffects } from "./toolEffects.js";

export const REVERSE_ENGINEERING_TOOL_CONTRACTS = [
  {
    name: "inspect_with_objdump",
    cli: true,
    ...toolContractMetadata(
      "inspect_with_objdump",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Inspect a local artifact with caller-selected objdump and GNU-style arguments; the executable implementation/version is unverified. operation disassemble optionally scopes to symbol; omission selects all code sections. operation architectures needs no path and captures -i output without establishing artifact support. Returns authoritative stdout/stderr and artifact SHA-256, with lossy UTF-8 and truncation explicit; there is no stable normalized disassembly format. DWARF debug links are off unless follow_debug_links true; external file identities remain unbound. DEBUGINFOD_URLS is cleared to prevent debuginfod requests. Omitted detail returns complete Evidence inline when it fits the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary when it fits and can be retained; if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the retained record. For larger CLI results, delivery includes a summary when it fits. Page a saved result with delivery.next or follow delivery.rerun when no copy was saved. Other MCP sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains complete Evidence and returns one command observation summary for later inspect_analysis_view/export via parent_evidence_id. command_timeout_ms bounds each phase; max_output_bytes independently bounds combined output (16 MiB default). Both apply next call without restart; truncation termination leaves completion unknown, and raising output does not raise client receive limits.",
    inputSchema: objdumpInputSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      commandObservationSchema,
      objdumpSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Disassemble code sections",
        input: { path: "/tmp/program", operation: "disassemble" },
      },
      {
        title: "List advertised BFD targets",
        input: { operation: "architectures" },
      },
    ],
  },
  {
    name: "execute_rizin_command",
    cli: true,
    ...toolContractMetadata(
      "execute_rizin_command",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        writesFilesystem: true,
        launchesProcess: true,
        accessesNetwork: true,
        mayDiscardData: true,
        executesForeignCode: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Run one caller-selected Rizin command on a local artifact. Commands/plugins can execute code, mutate files, access network and read outside the artifact; those external inputs are not Evidence-bound. Suppresses user settings/scripts but retains plugins. Raw stdout/stderr is authoritative, JSON is command-specific, and UTF-8 loss/truncation is explicit; output-limit termination leaves completion unknown. Rizin exits 0 even when its shell refuses a statement; completion_status rejected marks that refusal, and later statements did not run. Other command failures can still exit 0, so inspect stderr before treating empty output as absence. Before each command REA also runs the selected executable with -v; provider.name/version come from its banner and can name another tool REA_RIZIN_COMMAND selected, such as radare2, or are assumed without an identifying banner (provider_identity). For raw images, asm_arch/asm_bits/asm_cpu select decoding and base_address maps offset 0; base_address also passes -n to skip loaders even on ELF, without REA confirming either. An admitted command retires shared binary analysis: call close_binary first if Ghidra or a resource-only session is active, then open_binary after effects settle. command_timeout_ms is one shared wall-clock budget for the whole call (preflight, helper identification and the command each draw from it), and max_output_bytes bounds combined output (16 MiB default); both apply next call without restart and do not raise client receive limits or persistent debugger deadlines.",
    inputSchema: rizinInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Inspect binary information",
        input: { path: "/tmp/program", command: "iI" },
      },
    ],
  },
  {
    name: "execute_radare2_command",
    cli: true,
    ...toolContractMetadata(
      "execute_radare2_command",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        writesFilesystem: true,
        launchesProcess: true,
        accessesNetwork: true,
        mayDiscardData: true,
        executesForeignCode: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Execute one caller-selected Radare2 command against a local artifact using the Radare2 CLI profile that suppresses user rcfiles while retaining plugins. Preserves decoded stdout and stderr inline with SHA-256 Evidence, up to a shared combined limit of 16 MiB by default; max_output_bytes selects another bound for the next call. Invalid UTF-8 bytes are represented by replacement characters and flagged in Evidence limitations. output_truncated reports output beyond that limit and completion_status is unknown if buffer enforcement terminated the process. Radare2 commands and retained plugins can execute foreign code, mutate files, access the network, and read files outside the selected artifact; identities and contents of those external inputs are not bound to Evidence. Command effects depend on the Radare2 command and loaded plugins; JSON is command-specific and raw output remains authoritative. In a shared MCP server, this admitted command closes any active binary-analysis session; after its effects have settled, call open_binary before further analysis. Close an active Ghidra session explicitly first. Optional command_timeout_ms is one wall-clock budget in milliseconds for the whole call (default 120000): target preflight, helper identification and the command each use what remains of it; omitted means 120000 and the value applies on the next call. It does not raise max_output_bytes.",
    inputSchema: radare2InputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Inspect binary information as JSON",
        input: { path: "/tmp/program", command: "ij" },
      },
    ],
  },
  {
    name: "compare_with_radiff2",
    cli: true,
    ...toolContractMetadata(
      "compare_with_radiff2",
      toolEffects({
        mutatesSession: false,
        launchesProcess: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Compare two local artifacts with the caller-supplied radiff2 tool. `operation: functions` maps to `-Cj -A` and returns radiff2's function-level diff as JSON in stdout; `operation: bytes` maps to `-A` and returns the byte-level diff text, which covers the files' common prefix: radiff2's static byte mode compares only up to the shorter file, so trailing bytes present in one file alone do not appear as change records. The comparison is read-only and offers no arbitrary-command surface. Evidence digests cover both operands: `path_a` names the Evidence subject, while `path_b` reports `path_b_sha256`, `path_b_sha256_after` and `path_b_changed` in the result instead. Both operands must be readable regular files before launch. Preserves decoded stdout and stderr inline, up to a shared combined limit of 16 MiB by default; max_output_bytes selects another bound for the next call. output_truncated reports output beyond that limit and completion_status is unknown if buffer enforcement terminated the process. JSON is radiff2-version-specific and raw output remains authoritative. The comparison neither reads nor alters the active analysis session, so an open target stays usable after it returns. Optional command_timeout_ms is one wall-clock budget in milliseconds for the whole call (default 120000): helper resolution, dependency probes, target preflight and the command each use what remains of it; omitted means 120000 and the value applies on the next call. It does not raise max_output_bytes.",
    inputSchema: radiff2InputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Compare function-level differences",
        input: {
          path_a: "/tmp/program-a",
          path_b: "/tmp/program-b",
          operation: "functions",
        },
      },
    ],
  },
  {
    name: "inspect_with_rabin2",
    cli: true,
    ...toolContractMetadata(
      "inspect_with_rabin2",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Inspect one local artifact with the caller-supplied rabin2 metadata extractor. The fixed operation set is read-only and offers no arbitrary-command or extraction surface: file_info, headers, sections, segments, symbols, imports, exports, relocations, strings, classes, libraries, entrypoints, resources, sub_binaries (fat binaries), version_info, and all. Output is rabin2's JSON for the selected operation; field names are tool-version-specific, raw stdout/stderr remain authoritative, and REA does not normalize them into a version-independent schema. Preserves decoded stdout and stderr inline, up to a shared combined limit of 16 MiB by default; max_output_bytes selects another bound for the next call. output_truncated reports output beyond that limit and completion_status is unknown if buffer enforcement terminated the process. Optional command_timeout_ms is one wall-clock budget in milliseconds for the whole call (default 120000): target preflight, helper identification and the command each use what remains of it; omitted means 120000 and the value applies on the next call. It does not raise max_output_bytes.",
    inputSchema: rabin2InputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "List ELF sections",
        input: { path: "/tmp/program", operation: "sections" },
      },
    ],
  },
  {
    name: "execute_rasm2",
    cli: true,
    ...toolContractMetadata(
      "execute_rasm2",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Convert bytes to instructions (operation disassemble) or instructions to bytes (operation assemble) with the caller-supplied rasm2 tool. No artifact is read; the input is one line of hex bytes or assembly text, and assemble input that names a file through .incbin is refused before launch. Optional arch, bits (8/16/32/64), cpu, big endian, intel/att syntax, and a hexadecimal start address select the architecture plugin and decoder settings; rasm2 owns those vocabularies and builds differ. Output depends on the installed plugins: REA does not confirm the decoded assembly or assembled bytes, raw stdout/stderr remain authoritative, and there is no version-independent schema. Preserves decoded stdout and stderr inline, up to a shared combined limit of 16 MiB by default; max_output_bytes selects another bound for the next call. output_truncated reports output beyond that limit and completion_status is unknown if buffer enforcement terminated the process. Optional command_timeout_ms is one wall-clock budget in milliseconds for the whole call (default 120000): target preflight, helper identification and the command each use what remains of it; omitted means 120000 and the value applies on the next call. It does not raise max_output_bytes.",
    inputSchema: rasm2InputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Disassemble AArch64 bytes",
        input: {
          operation: "disassemble",
          input: "7f2303d5",
          arch: "arm",
          bits: 64 as const,
        },
      },
    ],
  },
  {
    name: "inspect_with_rafind2",
    cli: true,
    ...toolContractMetadata(
      "inspect_with_rafind2",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Search one local file with the caller-supplied rafind2 tool. The fixed operation set is read-only: string (-s), wide_string (-S), regex (-e, /pattern/flags; rafind2 matches inside fixed read blocks and does not carry a partial match across a block boundary, so a match that straddles one can be missed and an empty result does not prove absence), hex (-x, optional '.' nibble masks), and magic (-m). Optional from/to bounds (-f/-t, hexadecimal addresses) and alignment (-a) narrow the search; keywords are passed unchanged and rafind2 owns their syntax. Output is rafind2's JSON array of hits; field names are tool-version-specific, raw stdout/stderr remain authoritative, and REA does not normalize them into a version-independent schema. Preserves decoded stdout and stderr inline, up to a shared combined limit of 16 MiB by default; max_output_bytes selects another bound for the next call. output_truncated reports output beyond that limit and completion_status is unknown if buffer enforcement terminated the process. Optional command_timeout_ms is one wall-clock budget in milliseconds for the whole call (default 120000): target preflight, helper identification and the command each use what remains of it; omitted means 120000 and the value applies on the next call. It does not raise max_output_bytes.",
    inputSchema: rafind2InputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Find a string",
        input: { path: "/tmp/program", operation: "string", pattern: "needle" },
      },
    ],
  },
  {
    name: "execute_rahash2",
    cli: true,
    ...toolContractMetadata(
      "execute_rahash2",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Hash a local file or one string with the caller-supplied rahash2 tool. The fixed operation set is read-only: hash hashes the whole file, block_hash emits one hash per block_size-byte block for every selected algorithm, string_hash hashes the provided input instead of a file, and input is not accepted for hash and block_hash. algorithms selects one to eight algorithm names (-a, default sha256); encryption and decryption modes are not exposed. Output is rahash2's JSON array of {name, hash} records; algorithm names and encodings follow the installed tool and raw stdout/stderr remain authoritative. A block_hash record carries no block offset: N blocks and M algorithms produce N*M records, which rahash2 6.2.6 groups by algorithm (algorithms order, blocks in file order within each group), so match a digest to its block by its position inside its group and treat the record order as tool-version-specific. Preserves decoded stdout and stderr inline, up to a shared combined limit of 16 MiB by default; max_output_bytes selects another bound for the next call. output_truncated reports output beyond that limit and completion_status is unknown if buffer enforcement terminated the process. Optional command_timeout_ms is one wall-clock budget in milliseconds for the whole call (default 120000): target preflight, helper identification and the command each use what remains of it; omitted means 120000 and the value applies on the next call. It does not raise max_output_bytes.",
    inputSchema: rahash2InputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Hash a file with SHA-256",
        input: { path: "/tmp/program", operation: "hash" },
      },
    ],
  },
  {
    name: "inspect_with_rasign2",
    cli: true,
    ...toolContractMetadata(
      "inspect_with_rasign2",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Extract signature candidates or inspect a FLIRT signature file with the caller-supplied rasign2 tool. The fixed operation set is read-only: list_signatures analyzes the selected artifact and returns rasign2's JSON signature records (-j); inspect_flirt parses a FLIRT .sig file and returns its signatures as text (-f, without -j, which rasign2 rejects for FLIRT files). REA never writes a signature database and exposes no script execution or SDB mutation. Signature fields, hashes, and matching metadata are tool-version-specific; raw stdout/stderr remain authoritative and are not normalized into a version-independent schema. Preserves decoded stdout and stderr inline, up to a shared combined limit of 16 MiB by default; max_output_bytes selects another bound for the next call. output_truncated reports output beyond that limit and completion_status is unknown if buffer enforcement terminated the process. Optional command_timeout_ms is one wall-clock budget in milliseconds for the whole call (default 120000): target preflight, helper identification and the command each use what remains of it; omitted means 120000 and the value applies on the next call. It does not raise max_output_bytes.",
    inputSchema: rasign2InputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "List signature candidates",
        input: { path: "/tmp/program", operation: "list_signatures" },
      },
    ],
  },
  {
    name: "inspect_with_radare2",
    cli: true,
    ...toolContractMetadata(
      "inspect_with_radare2",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Inspect one local artifact with the caller-supplied radare2 inventory commands. The fixed read-only operation set maps to radare2's `i` JSON commands: file_info (ij), sections (iSj), segments (iSSj), symbols (isj), imports (iij), exports (iEj), relocations (irj), strings (izj), classes (icj), libraries (ilj), entrypoints (iej), and hashes (itj). radare2 loads plugins but runs no analysis, so results describe the container and its tables. Output is radare2's JSON for the selected operation; field names are tool-version-specific, raw stdout/stderr remain authoritative, and REA does not normalize them into a version-independent schema. Preserves decoded stdout and stderr inline, up to a shared combined limit of 16 MiB by default; max_output_bytes selects another bound for the next call. output_truncated reports output beyond that limit and completion_status is unknown if buffer enforcement terminated the process. Optional command_timeout_ms is one wall-clock budget in milliseconds for the whole call (default 120000): target preflight, helper identification and the command each use what remains of it; omitted means 120000 and the value applies on the next call. It does not raise max_output_bytes.",
    inputSchema: radare2InspectInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "List sections",
        input: { path: "/tmp/program", operation: "sections" },
      },
    ],
  },
  {
    name: "analyze_function_with_radare2",
    cli: true,
    ...toolContractMetadata(
      "analyze_function_with_radare2",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Gather one function dossier from an ephemeral radare2 session: analysis (aaa) once, then read-only views of the selected function or address — disassembly (pdfj), call graph (agcj), cross references (axtj), and built-in pseudo-C (pdc). The session closes before the call returns, including on cancellation; Evidence binds the artifact digest (the subject can be unknown when the artifact identity is unresolved) and the result carries the selector, the views, the provider identity, the raw per-command records (command, output, truncation, completion, error flag and logs) as command_records, and limitations. A close whose stop cannot be verified is reported as a failure and kept for cleanup retry instead of being presented as a completed session. JSON view shape follows the installed radare2 build, so field names are tool-version-specific; command_records retain each raw reply. Optional command_timeout_ms is the per-command wall clock in milliseconds (default 120000); omitted means 120000 and the value applies on the next call. max_output_bytes is not accepted here because each session command keeps its own limit.",
    inputSchema: radare2FunctionInputSchema,
    outputSchema: evidenceResultOf(radare2FunctionAnalysisSchema),
    examples: [
      {
        title: "Analyze main",
        input: { path: "/tmp/program", function: "main" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
