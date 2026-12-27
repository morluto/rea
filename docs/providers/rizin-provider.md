# Rizin provider

Rizin is a local deep-analysis provider for native binaries. REA uses an
installed Rizin 0.9.1 or newer; it does not install or update Rizin.

Set `REA_RIZIN_COMMAND` to the Rizin executable. The Rizin suite tools also
derive `rz-bin`, `rz-asm`, `rz-hash`, `rz-find`, `rz-diff`, `rz-sign`, `rz-ax`,
`rz-gg`, `rz-run` and `rz-ar` from that executable's directory. Without the
setting, REA uses `rizin` and the `rz-*` tools from `PATH`.

## Analysis

The provider starts Rizin with `-N -0 -e scr.color=0` and runs `aaa` before the
first analysis operation. It supports procedure and string inventories,
assembly, callers and callees, references, instruction and byte reads, native
instruction inspection, load images, data-type inspection, annotations and
function dossiers. Select it explicitly with `--provider rizin` or
`"provider_id": "rizin"`. Automatic selection uses Rizin only when it is the
sole usable provider; when another provider is also usable, selection fails as
ambiguous and the caller chooses one explicitly.

Rizin 0.9.1 has no built-in C decompiler command. `procedure_pseudo_code` and
the pseudocode facet of `analyze_function` use `pdg` from the optional
rz-ghidra plugin or `pdd` from the optional jsdec plugin when the matching
core plugin is listed by `Lc`; otherwise they return RzIL lifted intermediate
representation from `plf` with `pseudocode_representation` and a limitation
stating that the text is not C or original source. Use Ghidra when C-like
decompilation is required.
`inspect_native_data_type` resolves a named type; address-linked type
inspection is not implemented in this build. `search_instructions` searches
instructions inside analyzed functions by mnemonic (literal or regex) and
operand text over the whole program, explicit start/end bounds or one
procedure; instructions outside analyzed functions are not searched, scalar
filters are not supported, and operand text is matched against rizin's opcode
operand strings. Rizin
instruction inspection reports mnemonic, disassembly, flow type, xref
addresses and operand tokens from rizin's opex operand descriptors; memory
addressing modes and read/write/indirect/computed reference flags are not
reported.

Address selectors accept a hexadecimal address or an analyzed rizin flag name
such as `main` or `sym.imp.puts`. `list_names` merges rizin's symbol inventory
(`isj`) and flag database (`flj`), excludes register and structural flags, and
reports import metadata from rizin. `list_procedures` and `search_procedures`
mark procedures at rizin import stub addresses as external thunks without a
resolved thunk target; local thunks are not classified.

Deep analysis admits executable images and raw binaries on x86-64 and arm64.
For a raw binary, REA launches Rizin from the target declaration with
`-n -E little -a x86|arm -b 64` plus `-m` for the base address and `-s` for
the entry point. It refuses raw ISA variants
such as Thumb, other architectures, non-executable targets such as databases
and archives, and universal Mach-O targets; extract a single-architecture
slice first. The Rizin suite commands can still read a universal artifact
directly.

## Tools

The Rizin suite exposes `inspect_with_rz_bin`, `execute_rz_asm`,
`execute_rz_hash`, `inspect_with_rz_find`, `compare_with_rz_diff`,
`inspect_with_rz_sign`, `convert_with_rz_ax`, `generate_with_rz_gg`,
`run_with_rz_run`, `archive_with_rz_ar`, `inspect_with_rizin` and
`analyze_function_with_rizin`, plus one-shot `execute_rizin_command` and
`debug-with-rizin`. The debug session tools
(`start_rizin_debug_session`, `rizin_debug_command`,
`rizin_debug_session_status`, `close_rizin_debug_session`) work on Linux,
macOS and Windows and use kill-on-close: closing a session stops its owned
Rizin process and the inferior. The target shares Rizin's stdin and stdout
descriptors, so a target that reads stdin can consume protocol bytes or block
a continue command until the command deadline stops the session, and target
stdout interleaves into captured command output.

## Sessions

`start_rizin_session`, `rizin_command`, `rizin_session_status` and
`close_rizin_session` expose a persistent analysis session over MCP. The
session accepts single-line Rizin commands, returns command Evidence with the
raw output in `raw_result.output`, and closes the owned process on request.
Commands can read and write files, access the network, load plugins or execute
target code; effects depend on the command and the installed plugins.

The session uses a 480000 ms startup and command deadline and a 16 MiB output
budget. It accepts at most eight
active sessions, sixteen pending commands, and retains at most 64 recent
protocol frames with a 16 KiB prefix per frame. These limits are fixed in this
build.

## Verification

The real-provider gate runs
`tests/boundary/providers/RizinAnalysisProvider.test.ts` and
`tests/boundary/mcp/rizinAnalysisSessionMcp.test.ts` against Rizin 0.9.1.
The suite tools and the analysis session both use the same
`REA_RIZIN_COMMAND`, so the gate exercises the executable resolution path that
agents use.
