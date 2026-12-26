# Binary Ninja headless provider

Choose `binary-ninja-headless` to analyze a local executable from the CLI or REA MCP without keeping a GUI open. REA starts a Python process, loads the file with the installed [Binary Ninja Python API](https://docs.binary.ninja/dev/batch.html), and waits for analysis. Each session owns its view. It cannot use unsaved GUI annotations or attach to a GUI.

## Prerequisites

- **Binary Ninja with its local Python API** installed locally. REA does not install, update or license it. The adapter was developed against 6.0.10905; the bridge uses the public Python API (`binaryninja.load`, `LinearViewObject.single_function_language_representation`, references, strings and function APIs), which earlier releases may not provide identically.
- **A license for your intended use.** [Vector 35’s Python guide](https://docs.binary.ninja/dev/cookbook.html) lists Commercial and above for headless use. Free and Personal cannot run this provider. For unattended jobs, check your license terms. [Vector 35’s FAQ](https://binary.ninja/faq/) describes a separate Linux-only Headless computer license and Ultimate floating licenses. A GUI MCP server or a Python package on disk cannot establish permission for unattended analysis. REA leaves licensing to Binary Ninja.
- **A Python 3 interpreter** that can load the installed API. On Windows, REA uses the interpreter bundled with Binary Ninja (`plugins\python\python.exe`) when `REA_BINARY_NINJA_PYTHON` is unset. Other hosts must name an interpreter. Vector35's `install_api.py` step is not required: REA passes the installation's `python` directory to the bridge, which checks the package origin before import. If the package disappears or Python selects a different installation, startup fails before REA opens a target.

## Configuration

| Setting                               | Meaning                                                                                                                                                                                                                                                                       |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BINARY_NINJA_INSTALL_DIR`            | Absolute installation directory that contains `python/binaryninja/__init__.py`. When unset, REA probes the vendor default only: `C:\Program Files\Vector35\BinaryNinja` on Windows and `/Applications/Binary Ninja.app/Contents/Resources` on macOS. Linux hosts must set it. |
| `REA_BINARY_NINJA_PYTHON`             | Absolute path of the Python 3 interpreter that runs the bridge. Required unless the Windows bundled interpreter exists. REA never searches `PATH`.                                                                                                                            |
| `REA_BINARY_NINJA_STARTUP_TIMEOUT_MS` | Absolute deadline for interpreter start, API import, target load, auto-analysis and any initial health check together. Later health checks each use the timeout set at startup. Decimal integer from 1 to 2,147,483,647; the default is 180,000 ms.                           |
| `REA_BINARY_NINJA_MAX_REPLY_BYTES`    | Maximum JSON reply size per operation. Defaults to 64 MiB. Change `binary-ninja-headless.max_reply_bytes` with `update_analysis_settings` for the next request, including on a running interpreter.                                                                           |

Run `rea doctor --provider binary-ninja-headless` to check the installation, or ask your agent to run it. This command checks files without starting an interpreter. Success confirms the installation paths only. The engine version, license and ability to analyze a file stay unverified until you run an analysis. A successful file check alone cannot make an audit-wide `rea doctor` report healthy.

In JSON output, `verifiedScope: "installation"` with `available: null` means the files passed inspection and the engine was not started. `not_configured` means no installation was selected or found, `runtime_missing` that the directory exists without the Python API package, and `executable_missing` that no interpreter was found. `runtime_unavailable` means the selected path could not be checked or used. Check the reported component and system error. On macOS and Linux the selected interpreter needs execute permission. Discovery leaves the license and engine version unverified.

```bash
export BINARY_NINJA_INSTALL_DIR=/opt/binaryninja
export REA_BINARY_NINJA_PYTHON=/usr/bin/python3
export REA_ANALYSIS_PROVIDER=binary-ninja-headless
rea function /absolute/path/to/program main --json
rea decompile /absolute/path/to/program 0x401000 --json
```

On Windows PowerShell the vendor default installation needs no path settings:

```powershell
$env:REA_ANALYSIS_PROVIDER = 'binary-ninja-headless'
rea function 'C:\samples\program.exe' main --json
```

Select the provider once through `REA_ANALYSIS_PROVIDER`, the CLI's `--provider binary-ninja-headless`, or MCP's `open_binary.provider_id`. `auto` never chooses this provider, even with a valid installation. In MCP use `update_analysis_settings` with `binary-ninja-headless.startup_timeout_ms` to give the next startup more time. Restart REA after changing paths in the launch environment.

REA MCP launches the same Python adapter as the CLI. It does not require the [vendor’s standalone MCP server](https://docs.binary.ninja/guide/mcp.html). To check a particular installation against the compiled CLI and REA MCP, run the [licensed fixture verification](../testing-lanes.md#checking-a-licensed-installation).

## What the owned interpreter does

REA starts the isolated interpreter in the selected installation’s `python` directory with UTF-8 stdio and bytecode generation disabled (`python -I -B -X utf8 -u bridge.py --api-from-cwd`). The bridge checks that Python selected `binaryninja/__init__.py` in that directory before importing the package. REA checks the directory reported by the bridge before opening the target. It sets `BN_DISABLE_USER_PLUGINS=1`, `BN_DISABLE_REPOSITORY_PLUGINS=1` and `BN_DISABLE_USER_SETTINGS=1`. Binary Ninja still maintains its own user directory, including its license and `lastrun` state, when it starts. REA owns the process through its usual Windows Job Object or POSIX process-group supervision and stops it on close, cancellation and failure.

If startup fails, check `details.diagnostics.bridge_code`. With `import_failed`, Python could not import the selected API. With `initialization_failed`, Python imported the API but Binary Ninja failed while reporting its engine details. This can include a license refusal. Read the engine message, correct the cause and retry the operation in the same MCP session. REA starts a fresh interpreter.

After startup, the bridge:

1. loads the file with `binaryninja.load(path, update_analysis=False)`;
2. hashes the Raw parent view in bounded reads and requires it to match the admitted SHA-256, and requires the resulting view type to match the admitted format (`PE`, `ELF` or `Mach-O`); a `Mapped` fallback view or different bytes fail closed before analysis;
3. runs `update_analysis_and_wait()` and reports the view, architecture, platform, entry point and function count. Function queries skip the full string inventory. The first health check counts strings if an inventory has not already supplied the count.
4. answers one request at a time over newline-delimited JSON on stdin/stdout, with Binary Ninja's own log redirected to stderr;
5. closes the view on REA's close request and exits.

Cancelling a queued request leaves the active request and its interpreter
alone. Cancelling a load or an in-flight bridge request stops the owned
interpreter. A startup timeout or protocol fault also retires it. REA
retains ownership if cleanup fails and retries cleanup before starting a
replacement. The next request then loads the file and runs analysis again.

## Reading one search match through MCP

Keep the binary open in one REA MCP session. For a large inventory, request
a summary and then read the matching rows from the retained Evidence.
This keeps the raw inventory available without sending it to the agent on
every call. The CLI command `rea search app main --kind procedures --provider binary-ninja-headless --json` returns complete search Evidence.

If the client refreshes its tool list, the optional
[hot/cold catalog](../getting-started/client-configuration.md#hotcold-catalogs)
can load just these two tools. Call `discover_tools` with
`{"names":["search_procedures","inspect_analysis_view"]}` and refresh the list.
With the default catalog, both tools are already available. If you restrict
the server's [tool families](../reference/mcp-contracts.md#tool-family-advertising-scope),
include `direct,application,session` for this workflow. The search belongs to
`direct`, the page reader to `application` and the Evidence reader to `session`.

1. Call `open_binary` with the local path and `"provider_id":"binary-ninja-headless"`.
2. Call `search_procedures` with `{"pattern":"main","detail":"summary"}`.
   Read `normalized_result.summary.row_count`. Counts describe the observed
   matches. A zero count cannot establish that a function is absent.
3. For a nonempty result, pass `normalized_result.parent_evidence_id` from
   the summary to `inspect_analysis_view` in the same session. Use that ID even
   if you already ran the search in the CLI. MCP retains session limitations
   by reference, so the CLI record can have a different ID.

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "<parent_evidence_id>"
  },
  "view": { "kind": "native-inventory", "offset": 0, "limit": 1 }
}
```

The first match is in `normalized_result.rows[0].record`. Follow
`normalized_result.coverage.next_offset` until it is null if you need more
rows. To read the entire search before `close_binary`, call `get_evidence_bundle`
with `{"detail":"records","filters":{"evidence_id":"<parent_evidence_id>"}}`.
Read the linked session limitations once using the same filter with their ID.
Use `{"detail":"complete"}` when you need the entire session bundle.
Reading a retained result does not refresh the underlying analysis.

## Target admission

REA admits PE, ELF and thin Mach-O executables whose detected architecture is x86, x86_64, arm, arm64, mips, powerpc or riscv. Universal Mach-O containers are refused because the whole-file digest cannot bind a slice; extract the slice with `lipo -thin`. Managed .NET PE images belong to REA's managed-code tools. Raw binaries, DOS images and GameCube DOL files need a provider with an explicit load profile such as Ghidra. Archives and analysis databases are not loaded.

## Coverage and evidence

The CLI includes session limitations in each Evidence record. MCP links them to one shared record for the target and analysis profile. Read it once with `get_evidence_bundle`, using `detail: "records"` and the linked ID in `filters.evidence_id`. Operation-specific limitations stay inline. The CLI and MCP can report the same observations with different Evidence IDs because the IDs cover both limitations and links.

| REA operations                                     | Binary Ninja source                                                       | Coverage boundary                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `list_procedures`, `search_procedures`             | `BinaryView.functions`                                                    | Every analyzed function with symbol type, auto flag, thunk flag and complete inclusive body ranges.           |
| `list_strings`, `search_strings`                   | `BinaryView.strings`                                                      | Detected string references with Binary Ninja's string type and byte length; undefined literals may be absent. |
| `procedure_address`                                | Exact match on short, full or raw symbol names, or the `0x` entry address | No expression evaluation; an ambiguous name fails with its candidate entries.                                 |
| `procedure_pseudo_code`                            | `LinearViewObject.single_function_language_representation` (Pseudo C)     | Binary Ninja's Pseudo C, not recovered source.                                                                |
| `procedure_assembly`, `read_function_instructions` | `Function.instructions`                                                   | Address-ordered disassembly without variable annotations.                                                     |
| `procedure_callers`                                | `Function.caller_sites` or references to a symbol or address              | A target without a body returns owners of call, code and data references. Coverage stays `unknown`.           |
| `procedure_callees`                                | `Function.call_sites` and `BinaryView.get_callees`                        | Resolved targets, including import slots named by their symbol; unresolved sites make coverage `partial`.     |
| `xrefs`                                            | `get_code_refs` and `get_data_refs` to the exact address                  | Code and data references; unresolved indirect flow stays unknown.                                             |
| `resolve_containing_procedure`                     | `get_functions_containing` and `get_segment_at`                           | Distinguishes outside segments from not in a function; overlapping functions resolve to the lowest entry.     |
| `analyze_function`                                 | All of the above plus basic blocks, variables and comments                | Shared REA dossier; incoming references are observed at the entry and basic-block starts.                     |
| `list_documents`                                   | The admitted target                                                       | One document per session.                                                                                     |

The dossier's reference edges carry Binary Ninja's code, call or data category in their unavailable-kind reason; typed reference flags such as read or write are not exposed. Local variables come from `Function.vars` with their stack displacement when stack-based. Symbols report `source` as `user_defined` for non-auto symbols, `imported` for import symbols, `default` for auto `sub_...` names and `analysis` otherwise. Segments are not listed yet: REA's segment contract admits only Hopper and Ghidra provenance, and extending it is a maintainer decision; `binary_overview` therefore reports procedure and string counts without segments.

Results are live observations with `cachePolicy: live`; they are never replayed from analysis snapshots because the analysis profile commits the installation, not the engine version. The engine facts in raw Evidence record the verified Raw SHA-256 and byte length alongside the core version, build ID, product type and interpreter version. REA checks the opening reply against the admitted path, digest, format and startup core version. A health reply that loses the open file or changes its path or core version retires that interpreter. The next request opens and verifies a fresh view. `provider.version` identifies the REA adapter.

### Reading detected strings

Binary Ninja's [string display value](https://api.binary.ninja/_modules/binaryninja/binaryview.html#StringReference) can replace invalid bytes. REA decodes the raw bytes using the reported string type. For UTF-16 and UTF-32, a byte-order mark takes precedence over the view’s byte order. When REA determines the byte order, `string.encoding` includes it, for example `utf-16-be`, and `encoding_status` is `inferred`. Raw Evidence records `byte_order_source` as `bom` or `view`. The byte count includes the mark, but the displayed text omits it. If neither source establishes a byte order, the reported UTF-16 or UTF-32 family and original byte count remain available.

If the byte order is unknown or decoding fails, `decoding.available` is `false` and the displayed value maps each byte to its Latin-1 character. The reported type and byte length stay visible. A genuine replacement character in valid text keeps its original meaning. A short read fails the request without returning a partial string as a complete observation.

## Verification

Adapter tests replace the Python interpreter with a Node fixture that speaks the same protocol (`tests/fixtures/fakeBinaryNinjaBridge.mjs`). They cover the isolated launch contract, inventory and function projections against the shared dossier and instruction-window schemas, caller-mistake attribution, startup failure attribution (import failure, digest and view-type mismatch, early exit), the startup deadline, cancellation during load, protocol faults, reply-size bounds and idempotent close. `bridge/binaryninja/test_rea_binaryninja_bridge.py` exercises the bridge's framing, digest check, facet selection and projections against a fake `binaryninja` module. Neither establishes real engine behavior.

The [testing guide](../testing-lanes.md#binary-ninja-headless) records the contributor’s Windows CLI run and unverified combinations. The reported product type alone cannot establish license eligibility.

## Limitations

- The provider does not serve `list_segments`, `list_names`, `procedure_references`, `read_bytes` or `procedure_info`.
- Cancelling active analysis stops the interpreter. The next operation pays the full startup cost.
- Universal Mach-O slices, raw binaries and forced load options are outside this provider’s target support.
