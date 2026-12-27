# Ghidra conformance corpus

These source-owned fixtures are compiled at verification time; generated
binaries and Ghidra projects are never committed.

For the one-shot function bundle handoff, run `npm run build:cached` and then
`node scripts/verify-real-ghidra-function-bundle.mjs` with `GHIDRA_INSTALL_DIR`
and `JAVA_HOME` set. The verifier compiles its own target, creates a project
with a synthetic history report, and exercises complete, summary, and
no-overwrite CLI delivery. It checks the target and project files for changes.

- `../c/riscv.c` and `riscv-probe.S` produce source-owned RV32/RV64 ELF images
  with double-float ABI declarations and an independently known instruction.
  `../c/riscv-float-abi.c`, `riscv-probe.S` and `riscv-isa-probe.S` produce
  typed and stripped RV32 ilp32 and ilp32f images whose calls cover every rule
  of the ilp32 and ilp32f policies, and an ilp32f image the bridge must refuse;
  `riscv-checks.mjs` holds each policy's expected storage and the call-site
  oracle. `../c/riscv-noreturn.c`, compiled separately with `-mno-relax`, adds
  to the ilp32 image an `auipc`+`jalr` call to a DWARF no-return function, whose
  fallthrough Ghidra's Listing must not keep. `riscv-noreturn-proof.S` adds
  calls to the same function that the repair's target proof must end (a
  four-instruction window, with or without registers it reads twice) or refuse
  (a five-instruction window and a jump into the window), and that keep their
  fallthrough when it refuses.
  `npm run verify:ghidra:riscv` exercises real CLI/MCP discovery,
  decompilation, argument storage, terminal calls, output schemas, profile and
  snapshot identity, admission and refusal diagnostics, immutable source bytes,
  and owned cleanup. It requires BYO Ghidra 12.2/JDK 25+ and RISC-V
  Clang/LLD/LLVM readelf/LLVM objdump; `REA_RISCV_CLANG`, `REA_RISCV_LLD`,
  `REA_RISCV_READELF` and `REA_RISCV_OBJDUMP` select existing tool commands.

- `../c/ppc64.c` and `ppc64-probe.S` produce source-owned ELFv2 PPC64
  executables in both byte orders, with TOC-using functions that have separate
  global and local entries and a VSX instruction only Power ISA languages
  decode. `npm run verify:ghidra:ppc64` exercises real CLI/MCP discovery,
  decompilation, the bound language, instruction bytes in file byte order,
  ELFv2 entry thunks, snapshot identity and shared-object refusal. It requires
  BYO Ghidra 12.2/JDK 25+, PowerPC Clang/LLD and GNU readelf;
  `REA_PPC_CLANG` and `REA_PPC_READELF` select existing tool commands.

- `ReaInstructionContextProbe.java` inspects source-owned ARM, Thumb, MIPS32
  and MIPS16 instructions through the production bridge in an ephemeral,
  read-only Ghidra project. It checks exact decoder-context register names,
  values and provenance; the ARM lane also injects an unavailable provider
  value. The `ghidra-bridge-sources` CI job runs both processor families. The
  input bytes are never executed.
- `ReaDecodeProbe.java` decodes source-owned instruction bytes from a
  language's default context and checks each mnemonic, length and optional
  complete operand. The `ghidra-bridge-sources` CI job runs it for `ARM:LE:32:Cortex`,
  `ARM:LE:32:v8-m` and `Xtensa:LE:32:default`; the bytes are never executed.

- `xtensa-fixture.mjs` writes windowed and call0 Xtensa ELF from annotated
  instruction bytes (`entry`, `l32r`, `call8`, `retw.n`; `call0`, `callx0`,
  `ret.n`), so the base lane needs no Xtensa compiler. `npm run
  verify:ghidra:xtensa` compares REA with GNU or LLVM readelf and exercises
  real CLI/MCP decoding, decompilation, output schemas, the header-selected
  language, the call0 `__call0` prototype, snapshots, `.xtensa.info`
  refusals, immutable source bytes and owned cleanup. `REA_XTENSA_CC` (for
  example `xtensa-esp32-elf-gcc`) also builds `../c/xtensa.c` and, with
  `-mabi=call0`, `../c/xtensa-call0.c`; `REA_XTENSA_LX106_CC` builds the call0
  source with an ESP8266 compiler; `REA_XTENSA_READELF` selects the reader. It
  requires BYO Ghidra 12.2/JDK 25+.

- `ReaComputedCallCoverageProbe.java` decodes source-owned x86-64 calls
  through a writable slot, a register and a direct target, injects only the
  slot call's recorded `COMPUTED_CALL` target, and reads callees through the
  production bridge. The slot case reports `complete` coverage of the recorded
  target. Callee discovery stays `unknown` and names the site. The targetless
  call has `partial` coverage and the direct call has `complete` coverage.
  Incoming coverage can also be complete with unknown caller discovery.
  The `ghidra-bridge-sources` CI job runs it. The bytes are never
  executed. It does not establish which references Ghidra's own analysis
  records for other slot shapes.
- `ReaParameterListProbe.java` decompiles source-owned x86-64 functions, two
  with Ghidra's default signature and four with authored `int f(void)`,
  `int f(...)`, `int f(int x)` and `int f(int x, ...)` signatures, through the
  production bridge. The `ghidra-bridge-sources` CI job checks each
  `native_api.parameter_list` basis and varargs flag, that value-flow
  parameters match the boundary, and that the named parameter before an
  ellipsis keeps the storage it has without one.
  It does not establish how analysis or imports set signatures; the bytes are
  never executed.
- `ReaAppleStackArgumentProbe.java` applies authored signatures through the
  production bridge to source-owned functions compiled by Apple clang with
  `-arch arm64 -O1`. Expected offsets are the ones those instructions load:
  packed `int`, `int`, `_Bool`, `_Bool`, `short`, `long`; a `float` directly
  after a three-`float` structure; a 16-byte structure kept whole when one
  integer register is left; a 12-byte integer structure in whole 8-byte slots;
  and an `__int128` after five `long` parameters in `x5` and `x6`, with the next
  two `signed char` parameters in `w7` and at stack offset 0. Storage-only cases
  use registers and offsets measured from the same compiler: 16-byte-aligned
  values after one, three, six and seven `long` parameters, padded and
  over-aligned structures, `_Complex` values, alone and as members, aggregates
  with a padded member, a three-`float` structure that does not fit the
  remaining registers, and unions that share member types. It also checks the
  stack arguments a caller passes, that reapplying a signature replaces the
  earlier storage, and that variadic and register-only prototypes keep Ghidra's
  storage. The `ghidra-bridge-sources` CI job runs it.
  It does not cover signatures Ghidra recovers itself or imports from DWARF; the
  bytes are never executed.
- `inventory.c` produces separate x86-64 debug and stripped ELF executables.
  It covers imports, an external `puts` function, linker thunks, source symbols,
  direct calls, a targetless callback call, two referenced strings, and a
  multi-block branch.
- `entry-aliases.c` preserves secondary imported entry labels, a bare-hex
  alias, and an interior label. The native CLI/MCP lane verifies entry selection,
  procedure search and feature tracing by the secondary name, annotation,
  interior-label rejection, and unchanged source bytes.
- `scripts/lib/real-ghidra-loader-entry.mjs` writes four minimal x86-64 ELF
  files. The native MCP lane compares two different entry functions without a
  symbol table, which must stay ambiguous, and two whose symbol table names the
  function `entry`, which must match by symbol.
- `cross-format.c` is freestanding so the verifier can produce AArch64 ELF,
  x86-64 PE, and x86-64 Mach-O targets from the same semantics. It preserves an
  exported entry, direct and indirect calls, a volatile string reference, and a
  multi-block branch across loaders.
- `relocation-symbol.c` builds an x86-64 ELF with named and unnamed dynamic
  relocations. The cross-format verifier checks their Ghidra observations through
  the public CLI without executing the artifact.
- `no-return.c` and `ReaNoReturnProbe.java` inject incorrect import flags into a
  real ELF or Mach-O analysis database, verify caller recovery, propagated flag
  repair and signature preservation, and retain genuine/unknown no-return calls
  and independently identified entries. Its computed calls to a local no-return
  function check the computed-call repair: a call whose target inline assembly
  fixes ends. A second recorded target, an existing flow override, a writable
  function-pointer slot and a conditional move each keep the fallthrough, body
  and pseudocode; the last two have one injected candidate. Run
  `npm run build:cached`, then `node scripts/verify-real-ghidra-noreturn.mjs`
  with the Ghidra/JDK environment below on Linux or macOS x64/arm64. On Linux,
  use a procps-compatible process table that exposes REA's current process for
  owned cleanup. It also checks named limitations through the real read-only TCP
  bridge and provider Evidence projection; default Unix-socket transport,
  Windows, and the reported Amethyst artifact need separate verification.
  Fixture target code is never executed.
- `ReaDecompilerFailureProbe.java` replaces the bridge decompiler after a real
  import of `cross-format.c`, so one function's decompilation fails. It checks
  that `analyze_function` still returns that function's assembly, callers,
  callees, references and basic blocks unchanged, marks pseudocode, native API
  and p-code value flow unavailable with the decompiler's reason, and that
  cancellation still ends the request. It checks that only a payload-exhaustion
  diagnostic names the payload setting, that the unstructured `PTRSUB`
  diagnostic names the Ghidra defect, and that any other diagnostic is reported
  without added recovery. It also injects read-ahead workers and
  checks that the carrying request decompiles its own function without waiting
  for workers to start; that workers match the queued work and none start for a
  single function; that a queued function is decompiled by its own request; that
  a finished or running worker result, including a timeout, is reported without
  decompiling again; that cancelling a waiting request cancels the running
  worker; that workers still opening are closed when read-ahead is disposed; that
  four real decompilers open the Program concurrently; that REA's own thread
  pool is used; and that a longer hint is clamped to one window. It
  checks that a read without decompiler options keeps the configured payload
  limit and completed decompiles while an explicit `null` restores the Ghidra
  default, and that a repeated decompile of code outside every function keeps
  the body Ghidra widened. Run `npm run build:cached`, then
  `node scripts/verify-real-ghidra-decompiler-failure.mjs` on Linux or macOS
  x64/arm64. The lane also parses the degraded dossier with REA's Ghidra output
  contract and checks the healthy provider path through the real read-only TCP bridge.
  Decompiler failure marks only that observation as live: retain its Evidence,
  retry after backend recovery, and keep healthy dossier snapshot reuse.
  The injection does not establish which natural inputs make the decompiler
  fail.
- `node scripts/verify-real-ghidra-decompile-timeout.mjs` (after
  `npm run build:cached`, Linux or macOS x64/arm64) compiles a generated shared
  library whose `rea_slow` function has 5,400 straight-line volatile statements
  and analyzes it through the real read-only TCP provider. The verifier starts
  the session with `REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS=20`, overriding any
  value in the caller's environment, and lowers the runtime setting
  `ghidra.decompile_timeout_seconds` to 1 within the session. The bridge still
  returns a decompile it completed under the same payload limit, so the verifier
  checks that reuse and then selects a payload limit it has not used. Ghidra's
  own decompiler stops at the deadline with no injection: `analyze_function` returns
  the listing facets with pseudocode unavailable and a live cache policy,
  `procedure_pseudo_code` fails with a message naming the setting, and after
  the limit is restored to 20 the same session decompiles `rea_slow` and
  `rea_small`. Before that, the same Program covers the native value-flow
  limits and a 1 MiB `ghidra.decompile_max_payload_mib` refusal, each followed
  by recovery. Set `REA_DECOMPILE_TIMEOUT_STATEMENTS` to change the fixture
  size, and `REA_CC` to select the compiler. The verifier budgets 1 MiB for
  generated C source and derives the maximum statement count from the
  worst-case line size before allocating the source. Larger or invalid counts
  are rejected before installation inspection or compilation.

- `loader-relocation.c`, `loader-relocation-provider.c` and
  `ReaLoaderRelocationProbe.java` exercise the production `ReaGhidraBridge`
  against a real imported Linux full-RELRO PIE ELF and a small shared library.
  The fixture's `.data.rel.ro` pointer is populated by an importer-created
  relocation. The probe proves that the `ET_DYN` program is marked relocatable
  by Ghidra but is still protected, checks the relocation byte range and
  read/write reference handling, and compares baseline/protected pseudocode.
  It also checks that a `-fno-plt` GOT caller retains identical pseudocode when
  its relocation blocks become volatile. Source `FileBytes` and block
  permissions must remain unchanged. `npm run
  verify:ghidra:loader-relocation` requires Linux, BYO Ghidra/JDK with its
  native decompiler, and a C compiler; the fixture is never executed.
- `shared-thunks.c` builds an ELF `-fPIC` shared library whose exported entry
  calls an exported leaf through a PLT thunk named after the leaf.
  `npm run verify:ghidra:thunk-calls` checks, through MCP and the CLI, that the
  leaf's callers include the entry rather than the thunk and that the thunk's
  callees include the leaf. `ReaThunkCallCoverageProbe.java` then moves the
  entry's call reference from the thunk's entry into its body, where Ghidra's
  caller getter does not look, and requires the production bridge to report
  partial caller coverage for the leaf. It requires Linux, a C compiler and
  BYO Ghidra 12.2 (other builds are refused) with JDK 25+. Fixture code is
  never executed.

`scripts/verify-real-ghidra.mjs` uses `cc`, `clang`, and `lld-link` by default;
`REA_CC`, `REA_CLANG`, and `REA_LLD_LINK` can select alternate commands. The
verifier requires the verified bring-your-own Ghidra 12.2 installation through
`GHIDRA_INSTALL_DIR` and validates header classification before starting the
provider. Provider admission accepts other 12.x (>=12.2) builds with an unverified-build limitation; this lane does
not.

Conformance compares semantic facts: provider/profile identity, function
classification, resolved call edges, typed references, strings/xrefs, and CFG
topology. It only requires provider pseudocode and assembly to be non-empty,
bounded, and address-bearing; it never compares their text with Hopper. The
callback fixture also proves that an unresolved targetless flow is not silently
promoted to a direct callee. Every target runs in a separate owned project and
must leave no process, socket, project, or runtime root after close.

`relative-switch-signed.S` models the AOSP RenderScript dispatch reported in
[issue #487](https://github.com/morluto/rea/issues/487#issuecomment-6087737312).
The AArch64 jump-table lane checks signed halfword offsets, the CBZ zero-entry
route, and selector biases of 0, 2 and 10. The nonzero biases exercise
overlapping and disjoint typed label/index ranges. REA
retains Ghidra's typed labels when the compared selector has an earlier register
definition; additional labels remain unknown until their relationship to the
typed switch selector can be proved. The oracle rejects extra numeric labels
and verifies each retained target against the source instruction immediate.
