# Source-built conformance fixtures

These sources provide known symbols, strings, and other facts for provider
tests. Run `npm ci` from the repository root. Install the platform tools
before running `npm run verify:fixtures`:

- macOS: Clang and the macOS SDK, found through `xcrun`. Swift fixtures
  also require `swiftc`.
- Linux: a C compiler. Use `cc` on `PATH` or select a compiler with `CC`.
  The builder uses `which` to find compiler names. An explicit compiler path
  in `CC` skips that lookup.
- Both platforms: `file`, `nm`, and `strings` on `PATH`.

The verifier builds the fixtures in ignored `build/conformance/`, records
hashes and toolchain versions in a manifest, and checks symbols and strings.
C fixtures produce Mach-O on macOS and ELF on Linux. Objective-C, Swift,
and N-API-like fixtures are macOS-only.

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

`scripts/create-ghidra-windows-fixture.mjs` generates PE applications and DLLs
for x86-64, x86, ARM, and ARM64. The x86-64 application is the default for
`npm run verify:ghidra:windows`. The verifier reads the generated file without
executing it and checks its SHA-256 against the Ghidra session and runtime
records. It also checks the read-only operation inventory, transport, and
cleanup on the self-hosted Windows runner.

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
