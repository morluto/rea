# Binary Ninja provider

REA adapts the MCP server built into the Binary Ninja GUI into its native analysis tools. It connects as an MCP client to a file you already opened in Binary Ninja, binds that file to the selected target by digest, and calls only read-only built-in `bn_*` tools. REA does not install, update, license, or launch Binary Ninja, and it never opens, saves, closes, renames, retypes, or comments on anything in your analysis.

The GUI MCP server ships with Binary Ninja **6.0 and later** in every GUI edition, including Personal, and runs on native Windows. Earlier releases and third-party plugins named `binary_ninja_mcp` expose a different protocol and are not supported. The headless `binaryninja_mcp` stdio server is not used by this adapter.

## Start the Binary Ninja MCP server

1. In Binary Ninja, enable the `ui.mcp.enabled` setting and restart.
2. Open the original executable you want REA to analyze, and wait for initial analysis to finish.
3. Select **Plugins > MCP > Start Server**. **Plugins > MCP > Copy Connection Info** shows the exact URL and any `Authorization` header.

The documented default endpoint is `http://127.0.0.1:24642/mcp`. When you set `ui.mcp.token`, Binary Ninja requires `Authorization: Bearer <token>`.

## Register the server with REA

Write the connection details to a JSON file and point `REA_BINARY_NINJA_MCP_CONFIG` at it:

```json
{
  "url": "http://127.0.0.1:24642/mcp",
  "headers": { "Authorization": "Bearer <token>" }
}
```

Omit `headers` when no token is configured. A client-style `{ "mcpServers": { "binaryninja-gui": { ... } } }` file naming exactly one server is also accepted. The URL must use `127.0.0.1` or `[::1]` without credentials, a query, or a fragment. Optional `timeoutMs` (default `300000`) bounds each request, and optional `maxInputBytes` (default 256 MiB) bounds the identity check described below.

```bash
export REA_BINARY_NINJA_MCP_CONFIG=/absolute/path/to/binary-ninja-mcp.json
export REA_ANALYSIS_PROVIDER=binary-ninja
rea function /absolute/path/to/program main --json
rea decompile /absolute/path/to/program 0x401000 --json
```

On Windows PowerShell:

```powershell
$env:REA_BINARY_NINJA_MCP_CONFIG = 'C:\analysis\binary-ninja-mcp.json'
$env:REA_ANALYSIS_PROVIDER = 'binary-ninja'
rea function 'C:\samples\program.exe' main --json
```

Select the provider once through `REA_ANALYSIS_PROVIDER`, the CLI's `--provider binary-ninja`, or MCP's `open_binary.provider_id`. Without `REA_BINARY_NINJA_MCP_CONFIG` the provider reports `not_configured`, so `auto` selection is unaffected. A relative or empty path makes Binary Ninja unavailable at launch. Other MCP tools can still start. Set the variable to the absolute path of the configuration file or unset it and restart REA. `rea doctor --provider binary-ninja --json` validates the registration without connecting; server availability and the open file are checked when analysis starts.

Use a regular UTF-8 JSON file no larger than 64 KiB. One optional byte order mark at the start counts toward this limit. Registration reads follow REA's provider inspection cancellation and retained-resource contracts. One inspection shares its registration with profile resolution; the resulting client factory binds those settings to that exact target and profile. A later inspection rereads the file, so repairing a registration or rotating its credentials does not require restarting REA. Header values stay outside the serialized profile commitment.

When a server echoes a configured transport credential in an error, REA masks both plain text and JSON-escaped values. With credentials configured, REA omits diagnostic text larger than 64 KiB before displaying an excerpt. Successful analysis results keep their original content.

To use it from an agent, add the registration path to REA's own MCP entry, keeping the token in the separate file:

```json
{
  "mcpServers": {
    "rea": {
      "command": "npx",
      "args": ["-y", "rea-agents@<version-with-binary-ninja>", "mcp"],
      "env": {
        "REA_ANALYSIS_PROVIDER": "binary-ninja",
        "REA_BINARY_NINJA_MCP_CONFIG": "/absolute/path/to/binary-ninja-mcp.json"
      }
    }
  }
}
```

## Target binding

Open the **original input** in both Binary Ninja and REA, not a `.bndb` database. REA finds the one open file whose path equals the selected target, then reads that file's Raw view through `bn_memory_read` in 64 KiB pieces and requires its SHA-256 to match the target. It repeats this check before each request and after reading analysis results, so edits between requests or during a request cannot reuse the original digest. Each check reads the whole Raw view; larger inputs require more MCP calls. The GUI does not provide an atomic snapshot, so concurrent edits that are undone between checks remain unobservable. A file opened twice, an absent file, or different bytes fail with recovery guidance; open the file and retry in the same session. Inputs larger than `maxInputBytes` are refused rather than partially verified.

REA admits PE, ELF, and thin Mach-O executables. The GUI adapter excludes `arm64_32` Mach-O files. For static inspection of these files, use `inspect_macho` or `rea inspect-macho <file>`. For a universal Mach-O file, extract a slice with `lipo -thin` and open it in both tools because the Raw view holds the whole file. Managed .NET assemblies belong to REA's managed-code tools.

Binary Ninja keeps one **active BinaryView** per MCP server, shared by every MCP client of that instance. REA selects the target's recommended analysis view before each request and checks after the request that it is still selected, failing rather than attributing replies from a switched view. Analysis must be idle. On close, REA tries to restore the most recent view you selected if its own selection is still active. If you switch views during a request, REA checks the active view before restoring its selection. REA's close releases only its MCP connection.

## Coverage and evidence

The adapter provides symbol inventory, procedure inventory and search, string inventory and search, procedure resolution, Pseudo C, assembly, raw instruction lines, callers, callees, address references, the admitted document, and a function dossier. Inventories follow Binary Ninja's `nextOffset` pagination and fail if a total changes while paging.

| REA operations                                     | Binary Ninja producer                                                         | Coverage boundary                                                                                         |
| -------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `list_procedures`, `search_procedures`             | `bn_function_list`, `bn_function_search`                                      | Complete producer pages, not proof that Binary Ninja discovered every function.                           |
| `list_names`                                       | `bn_symbol_list`, `bn_symbol_list_at`                                         | Includes distinct short and full names. Import slots and external placeholders retain separate addresses. |
| `list_strings`, `search_strings`                   | `bn_string_list`, `bn_memory_read`                                            | Defined strings; unsupported multi-byte encodings remain explicit limitations.                            |
| `procedure_address`                                | Function inventory with exact name or entry-address matching                  | No expression evaluation or containing-function inference.                                                |
| `procedure_pseudo_code`                            | `bn_function_decompile`                                                       | Producer Pseudo C, not recovered original source.                                                         |
| `procedure_assembly`, `read_function_instructions` | `bn_function_disassembly`                                                     | Producer disassembly with REA instruction-window contracts.                                               |
| `procedure_callers`, `procedure_callees`           | Function callers and callees, symbol lookup, data references and basic blocks | Shared entry addresses can limit coverage. Symbol caller discovery is partial.                            |
| `xrefs`                                            | `bn_data_xrefs_to` and function caller sites                                  | Always possibly incomplete; no claim of all code references.                                              |
| `analyze_function`                                 | Function metadata plus the readers above                                      | Shared REA dossier schema with explicit unavailable facets.                                               |
| `list_documents`                                   | Verified target binding                                                       | The admitted document only, not all open GUI files.                                                       |

The [official Binary Ninja MCP guide](https://docs.binary.ninja/guide/mcp.html) covers the producer's wider interface, including IL, analysis updates, and file management. The installed server's `tools/list` is authoritative for tool signatures; the macOS 6.0.10905 audit checked its function selectors, architecture arguments, view handles, pagination limits, and memory-read arguments against the production requests. Passing this adapter's verifier establishes its declared REA contracts on the tested target, not feature parity with the entire Binary Ninja API.

- **Names** are matched exactly by REA against Binary Ninja's function list and symbol list. For `xrefs`, `find_xrefs_to_name` and `procedure_callers`, an import name selects its concrete slot when an external placeholder has the same name. Multiple matching slots require an explicit address. They are never passed to Binary Ninja's expression evaluator, so `main+4` is a missing name rather than an address.
- **Regex searches** report their matching deadline and worker heap request in `binary_session` and the search result. Use `update_analysis_settings` with `regex.matching_deadline_ms` or `regex.worker_heap_request_mib` to adjust them.
- **Strings** cover the ranges Binary Ninja defines. Even a complete preview can stop at the ASCII prefix of a UTF-8 string. An empty search cannot establish that the text is absent. REA reports the byte length, encoding and whether the encoding was observed or inferred. The terminator is unknown. For truncated previews REA checks the prefix against the full read. If they disagree, the operation fails and preserves both replies as partial Evidence. REA decodes UTF-16 and UTF-32 only on little-endian architectures and reports a limitation for omitted strings.
- **Callees** reached through import slots are named from the symbol at the slot. Callees with neither a function nor a symbol are omitted and reported as partial coverage.
- **Callers of a symbol** such as an import slot can be queried by address or an unambiguous exact name. An unnamed address is also accepted when Binary Ninja reports a call or data reference to it. REA checks outgoing calls from analyzed functions for the exact target and associates reported data references with the basic blocks that contain them. These queries scan the function inventory. `discovery.callers` is partial because Binary Ninja may miss other code references. A complete `relationship_coverage` means REA returned all observed relationships.
- **Address references** combine data references to the exact address with the direct call sites of a function that starts there. Binary Ninja MCP does not expose other code references into an address, such as a `lea` of a string, so every `xrefs` result is marked as possibly incomplete and trace workflows keep a residual unknown.

Complete body ranges, typed reference edges, comments, referenced strings and names, basic blocks, and source locals are unavailable; empty dossier facets mean **unknown**, not observed absence. `provider.version` identifies the REA adapter; the Binary Ninja build is not reported by the MCP server, and `serverInfo` is recorded separately. Results are live and never replayed from snapshots. Binary Ninja MCP does not yet forward cancellation, so a cancelled REA request stops waiting without interrupting work Binary Ninja already started.

String reads use chunks of at most 64 KiB. An address-filtered `list_strings` request scans the inventory pages and reads string bodies only at the matching address. Before reading string bytes, REA checks the requested strings' estimated buffer, decoded text, retained replies, and serialized Evidence against current heap and process memory headroom. It also checks the Node.js buffer and string length limits for each entry. Insufficient memory returns a typed error with guidance to free memory or increase REA's Node.js heap allowance. The `maxInputBytes` setting controls Raw-view identity hashing.

## Verification

Adapter tests replay the protocol of Binary Ninja 6.0's GUI MCP server through a recording fixture and a loopback HTTP server, including authorization, protocol negotiation, pagination, escaping, identity mismatch, view switching, and selection restore. They also cover caller cancellation causes, startup retries after a lost selection reply, incomplete terminal pages, and aggregate string-memory admission. They do not establish real engine behavior.

`npm run verify:binary-ninja -- --target /absolute/path/to/program --procedure NAME` runs the production CLI and MCP server against a running Binary Ninja with the target open. It compares procedure identity, Pseudo C and assembly across the CLI and MCP function dossiers. It also checks MCP inventories, search, instructions, callers, callees, xrefs, invalid input and close, then verifies the input digest and restoration of a previously selected view. Add `--second-procedure NAME --second-marker TEXT` to verify function switching, `--expected-string TEXT` and `--expected-xref 0xSOURCE` for independent string and reference oracles, and `--report PATH` for private local diagnostics. Choose a new report path for each run. The verifier refuses to overwrite an existing file.

The initial real workflow used Binary Ninja Personal 6.0.10601 on Windows 10 x64 with the GUI MCP server (`binaryninja_ui_mcp` 0.1.0) and the shipped Windows `notepad.exe`, with procedure `wWinMain`, second procedure `wWinMainCRTStartup` (marker `__scrt_common_main_seh`), expected string `Software\Microsoft\Notepad`, and expected reference `0x140023ec1` taken from the disassembly of `__scrt_common_main_seh`. All checks passed.

A second real workflow passed on macOS ARM64 with Binary Ninja Personal 6.0.10905-Stable and `binaryninja_ui_mcp` 0.1.0. The target was the repository's `tests/conformance/c/fixture.c`, compiled with `clang -arch arm64 -O0 -g -fno-inline` into a thin Mach-O. Verification used `_rea_branch`, second procedure `_rea_entry` with marker `REA_C_ENTRY`, expected string `REA_C_ENTRY`, and expected incoming call site `0x100000660`, independently read from `xcrun otool -tvV`. The tested binary's SHA-256 was `bea51fbecc4774f025002f84dcd6aaec2f4fe8bcb7da38ea14ec6b21b0b0f121`; addresses and digest must be rechecked after rebuilding. Selecting the target's Raw view before verification also exercised restoration of a different shared MCP selection. All eight checks passed on this fixture, including the input digest comparison.

The macOS workflow also passed against the same source compiled with `clang -arch arm64 -O2 -fno-inline`, both with symbols and after `strip`. The optimized target's SHA-256 was `c88fa736c9fa74ec0d284451cdbaa43225dc98feb3ab31a98f63c611f35234cb`; the stripped target's was `ecdfac2a052a54b508df56e7ff73af11bd20ba0c31147c63123ce5e686c1dfbb`. Independent pre-strip `nm` and `otool` observations identified the branch entry at `0x1000005dc`, the second function at `0x1000005e8`, and its tail-call site at `0x100000614`. The stripped run used those entry addresses instead of source function names. Both runs passed all eight checks, including restoration of a selection belonging to another open fixture, with no unverified checks. These runs used the port onto upstream REA 6.7.0.

### Binary Ninja Free on Linux

Binary Ninja Free 6.0.10905-Stable on Ubuntu 24.04.5 LTS arm64 passed the eight GUI checks with a token-protected `binaryninja_ui_mcp` 0.1.0 server. The CLI and MCP used the same open files. This verifies the GUI connection only. Standalone Python analysis requires [an edition with headless access](https://docs.binary.ninja/dev/cookbook.html#loading-files-databases).

Five builds of [the C fixture](https://github.com/morluto/rea/blob/main/tests/conformance/c/fixture.c) used `rea_branch` as the first procedure and `rea_entry` as the second, with `REA_C_ENTRY` as the marker and expected string. Mach-O symbols have a leading underscore. The call site is the address of the call from the second procedure to the first. Read it from your own build with `objdump` or `otool` before passing `--expected-xref`.

| Target | CPU    | Compiler      | Observed call site |
| ------ | ------ | ------------- | ------------------ |
| ELF    | arm64  | GCC           | `0x40079c`         |
| ELF    | x86-64 | GCC           | `0x4011fe`         |
| Mach-O | arm64  | Clang         | `0x100000660`      |
| Mach-O | x86-64 | Clang         | `0x10000064e`      |
| PE     | x86-64 | MinGW-w64 GCC | `0x140001575`      |

Two additional arm64 ELF fixtures exercised pagination. The first returned 5,415 instructions and the second returned 4,975. Every address matched the independent disassembly. Each run restored the previously selected view, preserved the input digest and left the files open without saving a database.

The host was Linux for all seven runs. Testing a PE or Mach-O input there does not verify a Windows or macOS installation. The earlier Windows result belongs to the original proposal and has not been rerun after the upstream port.
