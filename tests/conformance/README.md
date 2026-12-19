# Source-built conformance fixtures

These sources are deliberately small semantic oracles for REA providers. On a
fresh checkout, run `npm ci` to install the verifier dependencies. Run
`npm run verify:fixtures` on macOS or Linux to compile them into the ignored
`build/conformance/` directory, emit a hash-and-toolchain manifest, and verify
their platform-native symbols and strings with local command-line tools. The
portable C, version, and large-inventory fixtures build as Mach-O on macOS and
ELF on Linux; Objective-C, Swift, and N-API-like fixtures remain macOS-only.

For a custom output directory, set `REA_CONFORMANCE_BUILD` to a new or empty
directory under `build/`, or one from a previous fixture build. Run
`npm run build:fixtures`, then verify that build with
`node scripts/verify-conformance-fixtures.mjs "$REA_CONFORMANCE_BUILD/manifest.json"`.
The builder keeps a `.rea-conformance-build` marker so you can retry an
interrupted build. It replaces generated files individually, leaves unrelated
entries in place and removes the previous manifest before rebuilding.

Only source files are versioned. Generated binaries, generated large-fixture
source, debug information, and manifests must remain under `build/`.

`ghidra/inventory.c` is also compiled into temporary Linux ELF debug and
stripped variants by `npm run verify:ghidra`. It fixes local functions, external
`puts` linkage, defined strings, and writable/executable memory needed to prove
the read-only Ghidra inventory contracts without committing a binary.

`scripts/create-ghidra-windows-fixture.mjs` separately emits a deterministic,
ignored native x86-64 PE application for the controlled Windows Ghidra P0 lane.
The generator and fixed SHA-256 are versioned; the `.exe` is never committed or
executed. `npm run verify:ghidra:windows` uses it to verify the admitted read-only operation inventory,
digest linkage, transport, and cleanup on the self-hosted real-Ghidra runner.

The C fixture fixes a known call chain and strings. The version pair fixes an
added symbol, changed string, and changed call relationship. The generated
large fixture contains 1,205 uniquely named functions and strings to verify that
providers return complete inventories. Objective-C, Swift, and N-API-like
fixtures provide metadata-oriented inputs without package
or network dependencies.

When updating the linker scripts in `esp/`, check the memory ranges against
the same sources used to build the fixtures.

- ESP32 and ESP32-C3 use `components/soc/<chip>/include/soc/soc.h` from
  ESP-IDF v6.1, with `esp32` and `esp32c3` as the chip names.
- The ESP32-C6 fixtures model the shared flash window in `memory.ld.in` and
  `sections.ld.in` under `components/esp_system/ld/esp32c6/` in ESP-IDF v6.1.
  The reservation overlaps the code by design. The RISC-V verifier passes
  `--no-check-sections` when linking these layouts.
- ESP8266 uses `MEMORY_MAP` in esptool v5.6.0's `targets/esp8266.py`.

`readiness/` adds source-only generated JavaScript CLI and Electron fixtures for
the repository's reconstruction-readiness verifier. `npm run verify:readiness`
inspects the compiled native fixture through CLI and checks JavaScript/Electron
static-analysis Evidence identity through CLI and MCP. It does not execute the
fixture applications. The development-owned evaluator under `readiness/report/`
separately checks synthetic report conformance; its nine stages do not describe
observed runtime journeys. The report keeps these scopes separate as documented
in `docs/development/reconstruction-readiness.md`.
