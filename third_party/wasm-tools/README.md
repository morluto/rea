# Bring-your-own wasm-tools

REA does not bundle, patch, install or download wasm-tools. Operators install it
(for example `brew install wasm-tools` or `cargo install --locked wasm-tools`);
REA finds it on PATH or at a well-known package-manager location, or uses the
absolute executable path in `REA_WASM_TOOLS_PATH`.

- Upstream: https://github.com/bytecodealliance/wasm-tools
- Verified release: https://github.com/bytecodealliance/wasm-tools/releases/tag/v1.264.0
- Source commit: `9929c14cfcaf56a0024eb43f7e41495bcda14cbc`
- Upstream license: Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT,
  https://github.com/bytecodealliance/wasm-tools/blob/v1.264.0/LICENSE-Apache-2.0_WITH_LLVM-exception
  (also `LICENSE-APACHE`, `LICENSE-MIT`)
- Runtime subcommands: `validate` (with and without `--validate-custom`),
  `objdump`, `print` (with and without `--skeleton`).
- Verification fixture compiler: `wasm-tools parse` (not a runtime step).

The adapter admits the release range stated in the
[WASM guide](https://github.com/morluto/rea/blob/main/docs/guides/wasm/wasm-artifacts.md#configure-wasm-tools);
1.264.0 is the only verified release. It records the resolved executable path,
SHA-256, exact banner and the arguments of each command.
Version admission identifies the supported producer profile; it does not certify
publisher authenticity. Operators remain responsible for trusted executable
provenance. No WebAssembly runtime, decompiler, replacement binary parser or
target execution is used.

Real verification on macOS arm64 used the Homebrew `wasm-tools` 1.264.0 bottle
at `/opt/homebrew/bin/wasm-tools`, SHA-256
`3d39f72d3c3b1b1216378c3bb06a019dac3cecb2a4b1dd97588f6327b59137e0`. This identifies that verification copy, not
arbitrary operator-supplied tools.

Before wasm-tools, this provider ran caller-supplied WABT 1.0.42
(`wasm-validate`, `wasm-objdump`, `wasm2wat`, https://github.com/WebAssembly/wabt).
Evidence recorded with that profile stays readable.
