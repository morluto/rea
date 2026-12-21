# UniFFI libraries

[UniFFI](https://mozilla.github.io/uniffi-rs/) generates the C ABI a Rust
library exposes to Kotlin, Swift, Python, C# and other bindings. The library
exports one scaffolding function per object, constructor, method, function and
callback interface, plus checksum and contract-version functions the bindings
call at load time. Use `rea inspect-uniffi-library engine.dll --json` or MCP
`inspect_uniffi_library` to recover that interface from a PE or ELF library's
exports, without loading or calling it.

The report groups the exports by namespace. Each namespace lists:

- `contract_version`: the value `ffi_<namespace>_uniffi_contract_version`
  returns;
- `objects`, named by their `free` and `clone` functions, each with its
  constructors and methods;
- `functions` and `callback_interfaces`;
- each constructor, method and function's API `checksum`, from
  `uniffi_<namespace>_checksum_*`;
- `metadata`: the `UNIFFI_META_*` buffers. NAMESPACE (crate name and
  namespace) and UDL_FILE (module path, namespace and UDL file stub) buffers
  are decoded; other kinds keep their kind code only;
- the count of RustBuffer, future and other runtime helpers, and any
  namespace symbol that follows none of these shapes.

Legacy UDL-contract assignments take precedence. Otherwise REA uses the
decoded crate name, or the decoded module path if there is no crate name.
When neither field is available, REA derives the owner from the metadata
symbol. A `NAMESPACE` or `UDL_FILE` buffer can therefore appear under the
crate namespace that carries its scaffolding exports even when its own decoded
`name` or `namespace` differs.

If the selected owner has no reported export namespace, or a competing legacy
contract leaves the assignment ambiguous, the buffer remains unassigned. The
report adds a limitation and coverage omission. Read `symbol` and `fields` on
each listed buffer for its own namespace declaration.

Contract versions and checksums are read from function bodies that only
return that constant:

- x86 and x86-64 `mov eax, imm32` or `mov ax, imm16`, optionally after
  `endbr64`/`endbr32`;
- arm64 `movz w0, #imm16`;
- in each case followed by `ret`.

Any other body leaves the value null and adds a limitation. Argument and
return types are not recovered: a UDL-based library embeds no type metadata,
and other metadata kinds are not decoded.

A null checksum can also mean that the library exports no checksum
function for that API. For example, compare three PE libraries with
the same contract version export and `uniffi_engine_fn_func_version`.
Run `rea inspect-uniffi-library engine.dll --detail complete --json`
and check the `version` function in the `engine` namespace.

| `uniffi_engine_checksum_func_version` | `checksum` | `coverage.status` |
| ------------------------------------- | ---------- | ----------------- |
| No such export                        | `null`     | `complete`        |
| Returns constant zero                 | `0`        | `complete`        |
| Only a `ret` instruction              | `null`     | `partial`         |

Preserve zero when comparing APIs. For a null value, check
`limitations` for undecoded constant returns and the export list for
the specific checksum symbol. A report-wide count of undecoded
functions cannot identify which symbol failed.

Symbol names alone cannot always tell which object owns a method:
`uniffi_ns_fn_method_engine_session_open` may be object `engine` method
`session_open`, or object `engine_session` method `open`. Such a method is
listed under the longer object name and counted in the limitations, and
coverage is then `partial`. A library without UniFFI exports is reported with
no namespaces and a limitation.

```sh
rea inspect-uniffi-library /absolute/path/listary_engine.dll --json
```

The per-call budgets are:

- `max_file_bytes`: 256 MiB by default, up to 1 GiB.
- `max_entries`: 262,144 export rows.
- `max_text_bytes`: 16 MiB of export names and reported text.
- `max_structure_bytes`: the bytes of one export or symbol table read, as
  for `inspect_native_exports`.

An exhausted budget fails without partial success and names the parameter
to raise.

## Delivery when detail is omitted

`inspect_uniffi_library` uses the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
when you omit `detail`. The CLI returns complete Evidence inline when it fits.
A larger result can return a summary with `delivery` facts about the budget
and complete size. The summary keeps the artifact identity, format and
architecture, coverage, per-namespace counts and namespace total, but omits
the full objects, methods, functions, checksums and metadata. If the summary
also exceeds the budget, the CLI returns the delivery facts without the
summary.

When the CLI retains the complete record, `evidence_bundle.path` gives the
bundle path and `delivery.next` pages it with `rea inspect-analysis-view`
without rerunning the analysis. With `--no-retain` or an unavailable cache,
`delivery.retained` is `"not-retained"`. Follow `delivery.rerun` to request
the full report inline or save it with a new `--evidence_output` path.

An MCP server that retains Evidence and offers `inspect_analysis_view` can
return the retained summary and page the complete record with kind
`evidence-json`. A server without retention returns the complete report when
`detail` is omitted and refuses explicit summary before scanning.

`--detail complete` / `detail: "complete"` requests the full report inline.
With `--detail summary`, the CLI requires
`--evidence_output /absolute/path/engine.evidence.json` to save the complete
report at a path you choose. MCP's transport limit still applies to complete
inline delivery.

Mach-O libraries are not supported; inspect their exports with
`inspect_macho`.
