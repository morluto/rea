# wasm-tools producer fixtures

`module.wat` is source-owned. wasm-tools 1.264.0 `wasm-tools parse module.wat -o
module.wasm` produced the binary whose bytes `moduleWasmBytes()` in
`artifact.ts` holds as hex; no binary is checked in. From it, REA's exact
subcommands produced `wasm-tools objdump --color never module.wasm`
(`objdump.txt`), `wasm-tools print --features all,-component-model --color
never module.wasm` (`decoded.wat`) and the same with `--skeleton`
(`skeleton.wat`).
The module has an imported function, exported memory/function, a `test`
custom section and the `name` section `wasm-tools parse` adds for `$foo`.
`wasm-tools print` keeps the custom payload as an `@custom` annotation and
prints the name section as identifiers.

Upstream tag commit: `9929c14cfcaf56a0024eb43f7e41495bcda14cbc`.
The separate real-tool verifier generates its own fixtures with wasm-tools and
compares exact producer output against the public CLI/MCP surfaces.
`custom-names.wat` covers newlines, quotes, Unicode, backslashes, embedded
section markers and NUL in custom names; objdump prints those names in Rust's
escaped `{:?}` form, which REA decodes and corroborates against the bytes.
It also covers leading U+FEFF, including a name distinct from the special `name`
section, and distinguishes a U+FEFF-only name from an empty name.
`module-names.wat` holds three `name` sections; wasm-tools validates at most one,
so its debug-name metadata is reported as uninterpretable.
`gc.wat` uses garbage collection: a recursion group, subtypes, packed fields,
abstract references and one export whose type refers to the module's own struct.
