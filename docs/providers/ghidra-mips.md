# MIPS ELF analysis through Ghidra

This lane extends native ELF analysis; it does not execute MIPS code or rehost
firmware. It advances the generic-MIPS portion of
[#718](https://github.com/morluto/rea/issues/718), not the whole firmware roadmap.
PSP/Allegrex has a [separate static-ELF profile](ghidra-psp.md) tracked in
[#1330](https://github.com/morluto/rea/issues/1330).

## Admission boundary

ELF `EM_MIPS` is retained as the provider-neutral `mips` family. The target also
retains class, byte order, `e_type`, raw `e_flags`, and inspected ABI declarations.
Recognition does not mean every provider or MIPS variant is supported. Existing
PE, managed and Mach-O architecture sets are unchanged.

The Ghidra lane admits ELF32 `ET_EXEC` and `ET_REL`, little or big endian, with
explicit o32 and `EF_MIPS_ARCH_32R2` flags and no machine-specific or ASE
encoding flags. These are header declarations, not proof that every instruction
conforms to that ISA. ELF64, n32/n64, unspecified ABI, microMIPS,
machine-specific variants and PSP PRX are not covered by this standard-instruction
lane. MIPS16 and plain MIPS32 shared images have the separate bounded profiles
below; other shared or compressed images remain unsupported. Their family may be identified, but provider selection returns the
specific unsupported constraint rather than guessing a compatible profile.

Ghidra also accepts ELF32 `ET_EXEC` and `ET_DYN` files that declare o32 and an
earlier ISA: MIPS-I, MIPS-II or MIPS32 Release 1. Many routers and cameras ship
such programs, for example with the flags `0x00001007`, `0x10001007` or
`0x50001007`. Only `NOREORDER`, `PIC` and `CPIC` may accompany the ISA and ABI
fields. REA pins the endian-matched 32-bit language and requires complete
inspection of ABI declarations. An ABI flags record, when present, must agree
with the ISA that the header declares. The pinned language also decodes later
MIPS32 instructions, so Evidence states that conformance to the MIPS-I or MIPS-II
subset is not established. A MIPS-I load takes effect one instruction late, which
Ghidra's MIPS32 languages don't model. For MIPS-I files, Evidence says that pseudocode
can be wrong where the next instruction reads the loaded register. Relocatable objects are limited to MIPS32 Release 1
and 2; Release 1 objects have the separate GNU soft-float admission described
below.

A second admission covers recordless legacy firmware images
([#1620](https://github.com/morluto/rea/issues/1620)): ELF32 `ET_EXEC` headers
declaring `EF_MIPS_ARCH_1` (MIPS-I, a zero ISA field), `EF_MIPS_ARCH_32` or
`EF_MIPS_ARCH_32R2` with an unspecified ABI
field, `EF_MIPS_ABI2` clear, and an _inspected_ absence of any ABI flags
record (a target whose record was merely not observed stays refused).
This lane refuses undefined ELF header `e_flags` bits and accepts the defined
`NOREORDER`, `PIC`, `CPIC`, `XGOT`, `UCODE`, and `OPTIONS_FIRST` bits.
For these images o32 is an analysis assumption derived from the ELF32/ET_EXEC
structure, recorded as `mips_abi_basis` in the profile and stated as a
limitation in Evidence, never a declared fact; floating-point ABI semantics
stay unverified. Ghidra's own header auto-selection picks a 64-bit language
for exactly these files, so the lane pins `-processor MIPS:<LE|BE>:32:default`
through a `provider-pinned` profile selection and checks the
bridge-reported `language_id` after import. On a fresh open, an explicit
`REA_GHIDRA_LANGUAGE_ID` selects a configured profile, with
`REA_GHIDRA_COMPILER_SPEC_ID` when supplied. If the target already has a pinned
profile, reopen it to resolve a new profile after changing the environment
override. An inspection that could not examine
every ABI declaration source does not establish the recordless admission
(target opening refuses a carved ELF whose section table extends past the
captured bytes, except for the recordless legacy `ET_EXEC` carve described
below). When a recordless legacy `ET_EXEC` ELF's only limitation is a
section header table that extends past the captured bytes, and the complete
program header table carries no `PT_MIPS_ABIFLAGS` record, the file is admitted
on this recordless lane. The unread section headers (including any uncaptured
`SHT_GNU_ATTRIBUTES` or `SHT_MIPS_ABIFLAGS`) stay unknown and are recorded as a
limitation in the profile and in Evidence, beside the o32 assumption. Any other
limitation, alone or with that one, is refused. The recordless MIPS-I lane pins
the same generic 32-bit language, which also decodes later MIPS32 instructions;
the session states that conformance to the MIPS-I subset is not established from
the header alone, and names the committed language when the caller selected a
variant instead of the pin. A committed profile is bound to the current target's
lane and captured ELF metadata before startup; reusing a profile resolved for the
other recordless lane is refused rather than exporting attribution for a target
it did not describe.

Explicit `EF_MIPS_FP64` and `EF_MIPS_NAN2008` declarations are refused. Their
absence is insufficient: Clang can emit identical `e_flags` for FP32, FP64 and
soft-float targets. Target resolution also reads the 24-byte ABI flags record
identified by `PT_MIPS_ABIFLAGS` and/or `SHT_MIPS_ABIFLAGS`, without relying on
section names or the record being inside the initial 4 KiB header probe.
Program and section declarations must agree; duplicate, conflicting, truncated
or out-of-file records are rejected. Stripped section tables and section-only
records are supported. Extended table numbering is explicitly unsupported.
A separate debug file from `objcopy --only-keep-debug` keeps the
`PT_MIPS_ABIFLAGS` header without its bytes. `inspect-artifact` can open such a
file, but its ABI flags stay unknown and this Ghidra lane refuses it. Open the
original binary instead.
GNU `SHT_GNU_ATTRIBUTES` sections are located by numeric section type; section
names never control detection. REA validates the full declared file extent before
applying its 4096-byte payload limit. It parses format version `A`, the `gnu`
vendor's file-scope `Tag_GNU_MIPS_ABI_FP` (4) and `Tag_GNU_MIPS_ABI_MSA` (8)
only. Unknown vendors, scopes or tags, repeated declarations, malformed lengths,
and out-of-file or oversized payloads remain refusals. A nonzero FP tag must
match the separate ABI flags `fp_abi` record;
value 0 (`ANY`) declares no requirement. The [GNU Object Attributes v1
format](https://sourceware.org/binutils/docs/as/Object-Attributes-v1.html) and
[GNU MIPS tag definitions](https://sourceware.org/binutils/docs/as/GNU-Object-Attributes.html)
are the format references. The MSA tag describes the vector
argument ABI, while the ABI flags ASE field describes instruction-set
extensions; REA does not treat those as interchangeable. The 128-bit MSA
argument ABI and unknown nonzero MSA values remain unsupported. Without a
separate ABI flags record, the legacy executable profiles accept absent, `ANY`
(0), double precision (1), or FPXX (5) attributes. The GNU-attribute-backed
profiles below use the explicit declaration to select the storage model. Parsed
values are retained in the MIPS analysis profile.
Except for the recordless legacy `ET_EXEC` carve admitted above, a carved ELF
whose section header table extends beyond the captured file is refused when the
target is opened, before provider selection, as is every ELF declaration beyond
EOF ([installation](../getting-started/installation.md#ghidra)). The refusal
names the declared range and the file size. It applies even when a
program-header ABI record was captured: an uncaptured section header could carry
an unsupported or conflicting declaration, so the captured bytes are not
analyzed as a complete smaller program. The provider also refuses any other
incomplete ABI declaration inspection. A missing program-header record does not
make ABI declarations or `SHT_GNU_ATTRIBUTES` in uncaptured sections absent or
supply a default ABI: the recordless carve admitted above keeps them as an
unknown, recorded limitation, and its o32 basis remains an assumption, not a
declaration.
The field layout follows
[`Elf_MIPS_ABIFlags_v0`](https://github.com/bminor/glibc/blob/master/elf/elf.h).

When an ABI flags record is present, the MIPS32r2 profile requires version 0,
MIPS32r2, 32-bit GPRs, no CPR2, no ISA extension, ASE or unknown general
flags, and one of two floating-point declarations: 32-bit CPR1 with a
double-precision or FPXX ABI, or no CPR1 with the soft-float ABI. Other
combinations, including single-float, FP64 and unspecified ABIs, are refused.
Older toolchains can declare the calling convention in GNU attributes without
emitting an ABI flags record. When inspection confirms that the record is
absent, the standard-instruction profile also accepts explicit o32
executables and shared libraries of the four ISAs above, and relocatable objects
with the `EF_MIPS_ARCH_32R2` header encoding, that have a GNU double-precision
hard-float (1), soft-float (3), or FPXX (5) declaration. FPXX
[needs at least MIPS-II](https://sourceware.org/binutils/docs/as/MIPS-FP-ABI-Variants.html),
so REA refuses it on a MIPS-I file.
[GNU binutils also uses this encoding for Releases 3 and 5](https://sourceware.org/legacy-ml/binutils/2014-05/msg00199.html).
Without the ABI flags record, the exact ISA revision remains unverified. The
real Ghidra fixtures for this encoding cover Release 2.

An executable or shared library without an ABI flags record doesn't say how it passes
floating-point values when it also has no GNU attribute, or has the value 0 (`ANY`).
REA opens it with Ghidra's default o32 model, which can use floating-point registers,
leaves `mips_fp_abi_basis` out of the profile, and says so in Evidence. If the program
was built for software floating point, its `float` and `double` arguments and results
may be wrong in pseudocode. Relocatable objects still need the declaration.

ELF32 relocatables (`ET_REL`) with explicit o32 and the
`EF_MIPS_ARCH_32` encoding for MIPS32 Release 1 also qualify when complete
inspection establishes that the ABI flags record is absent and the GNU
[FP ABI attribute declares soft-float](https://sourceware.org/binutils/docs/as/MIPS-FP-ABI-Variants.html)
(value 3). The ELF header supplies the ISA encoding, and the attribute supplies
the calling convention. This Release 1 admission covers soft-float relocatables
in either byte order, with the usual [relocation and address limits](#relocatable-objects).

For all these encodings, only `NOREORDER`, `PIC` and `CPIC` may accompany the ISA
and ABI fields of a file without an ABI flags record.
REA verifies the byte-order-matched MIPS32 language and the `default` compiler
specification at import. A matching `REA_GHIDRA_LANGUAGE_ID` setting with no
compiler override uses the same verified compiler. The existing o32 soft-float
storage policy applies when selected. For FPXX the analysis uses the 32-bit
compatible register mode.
The profile records `mips_abi_basis: declared-o32-header`, adds
`mips_fp_abi_basis: gnu-attribute` when the attribute states the calling convention,
and preserves the missing record as null.
Fields specific to the missing record remain unrecorded. The other legacy
executable profiles still report floating-point storage as unverified.
Unknown record values remain available for diagnosis. Calling-convention checks
cover the documented models and fixtures rather than all floating-point behavior.

### MIPS16 shared images

A separate profile admits ELF32 `ET_DYN`, either byte order, declaring explicit
o32, MIPS32r2 and exactly the MIPS16 ASE. Machine variants, n32, FP64 and NAN2008
remain refused. Source inspection must examine the complete dynamic relocation
declarations through uniquely mapped file-backed `PT_LOAD` ranges. This profile
verifies `R_MIPS_NONE` and symbol-index-zero `R_MIPS_REL32`; section declarations
must describe that same dynamic table. Unavailable section headers and additional
section relocation tables (including `--emit-relocs` output) remain unsupported.
Symbol-bearing REL32,
other relocation types, RELA and PLT declarations remain unsupported. A real
negative control shows that Ghidra can normalize a symbol-bearing MIPS16 function
pointer to an even address, losing the source mode tag. REA refuses that shape
rather than rewriting the source or silently repairing the analysis result.

The profile pins the endian-matched `MIPS:<LE|BE>:32:default` processor and default
compiler specification, and checks the bridge-reported language after import.
The generic processor preserves mixed MIPS32/MIPS16 code through per-address
`ISA_MODE` context; a global `16e` processor would impose one mode across the
image. A caller-selected incompatible processor or compiler specification is
explicitly refused without replacing the requested choice.

An observed ABI flags record must agree with the header and MIPS16 ASE, and
must declare the same verified floating-point combinations as the standard
lane. With no observed record, every ABI declaration table must have been
completely examined. The header still declares o32, but floating-point ABI
semantics remain unknown and are stated in Evidence; selecting the default
compiler specification does not establish floating-point storage. Partial
section tables do not prove record absence. The existing soft-float prototype
policy applies when the source explicitly declares soft-float.

Returned addresses are analysis coordinates, not runtime load addresses.
`inspect_native_load_image` preserves original relocation bytes, current loaded
memory bytes and provider status. External GOT bindings remain unverified
without their defining images. The provider's `modified_sha256` describes its
ephemeral relocated image and can differ from `original_sha256`; it does not
mean that the caller's artifact was written. `inspect_native_instruction` retains the program
language variant in `mode` and reports actual per-address `ISA_MODE` separately
in `decoder_context`, including null when unavailable. Artifact bytes and digests
remain unchanged; this workflow does not execute the shared library.

The optional real-provider check builds eight source-owned GNU controls, covering
both byte orders, mixed MIPS32/MIPS16 code, declared and absent ABI records, and
the rejected symbol-bearing and additional section relocations. It compares source instruction bytes,
function symbols and the local function-pointer tag with actual CLI/MCP results,
checks context through a snapshot round trip, and verifies process cleanup.
It requires caller-supplied GNU MIPS cross-binutils and Ghidra; no fixture target
is executed or patched after linking. Floating-point behavior of compressed
functions is not established by these integer controls.

```bash
REA_MIPS_AS=/absolute/path/to/mips-linux-gnu-as \
REA_MIPS_LD=/absolute/path/to/mips-linux-gnu-ld \
GHIDRA_INSTALL_DIR=/absolute/path/to/ghidra \
npm run verify:ghidra:mips-shared
```

### Plain MIPS shared images

A third profile admits plain position-independent shared libraries (`ET_DYN` with
no ASE encoding flag) in either byte order, with explicit o32, one of the ISAs
MIPS-I, MIPS-II, MIPS32 Release 1 or Release 2, and the same floating-point ABI
rules as the executable lane. Position-independent executables, which
declare `DF_1_PIE` or `PT_INTERP` without `DT_SONAME`, use the same profile and
link base. One that also declares `EF_MIPS_ABI_ON32` or `EF_MIPS_32BITMODE`
stays refused. The profile records `declares_pie` and `has_interpreter`, and session
Evidence names the image kind. A shared library declaring both an interpreter
and a SONAME uses the shared-library model.
As for MIPS16, source inspection must examine the complete dynamic relocation
declarations. This profile verifies `R_MIPS_NONE`, symbol-index-zero and symbol-bearing
`R_MIPS_REL32`, and the TLS loader slots `R_MIPS_TLS_DTPMOD32`,
`R_MIPS_TLS_DTPREL32` and `R_MIPS_TLS_TPREL32`; other relocation types remain
refused. Android packed relocation and legacy Android RELR declarations leave
shared-load coverage unavailable in the MIPS profiles. An Android prelink
trailer also prevents admission because Ghidra prefers its base over the
program headers. The support lane is `elf32-dyn-o32-<isa>-standard`, where `<isa>` is
`arch1`, `arch2`, `arch32` or `arch32r2`. It covers files with a consistent ABI flags
record, with a GNU floating-point declaration, and with neither. REA pins the language
from the declared byte order, except for Release 2 files with an ABI flags record.

REA imports the image at its own ELF image base (`-loader-imagebase`, the
lowest `PT_LOAD` address among the first 20 program headers, as Ghidra computes
it) and commits that base in the analysis profile; the session handshake must
report it. Ghidra's default moves a library linked at 0 to `0x10000` and then
shifts only nonzero local GOT entries, so a GOT page entry for page zero (how
GNU-ld-built libraries call static functions in their first 64 KiB) keeps the
unshifted value and calls through it decompile to wrong addresses. At the link
base nothing moves: returned addresses equal those readelf and objdump report,
and every GOT entry is correct as stored. They are not a process's runtime
addresses. Because the image base is an import option, checkpoint mode
(`REA_GHIDRA_CHECKPOINT_DIR`) and caller-selected existing projects refuse this
lane rather than open a Program placed by another import; unset the setting to
analyze the library through REA's own import.

Ghidra fills the global GOT itself. Entries for undefined symbols point into its
`EXTERNAL` block, or, for imported functions with a `.MIPS.stubs` lazy-binding
stub, hold the stub address as glibc does before the first call. Either way,
calls through the GOT name the imported function without resolving its
defining image. TLS slots hold values only the dynamic loader assigns (module
index, TLS offsets); Ghidra reports those relocations `UNSUPPORTED` and leaves
their bytes unchanged, and Evidence says so.

MIPS header and ABI record facts are committed in the analysis profile so
interpretation changes invalidate profile-bound snapshots. The support-lane
identity is versioned independently of file identity. Evidence, lifecycle
outputs and saved snapshots preserve the `mips` family. Hopper and IDA adapters
do not implicitly gain MIPS support. Windows Ghidra P0 does not admit MIPS targets.

### Soft-float prototype

Ghidra's MIPS32 compiler specifications model hard-float o32 only: a typed
`float` or `double` parameter is bound to `$f12`/`$f14` and returned in `$f0`.
Soft-float o32 passes those values in integer registers and stack slots, so a
typed prototype (for example from DWARF) would make the decompiler read FPU
registers the code never writes and drop the real dataflow. That applies to
functions, external functions and indirect calls through typed function
pointers alike.

For soft-float targets REA commits
`mips_soft_float_storage: o32-soft-float-prototype-v1` in the analysis profile
and runs `ReaGhidraMipsSoftFloat.java` after auto-analysis. The script encodes
the program's own default o32 prototype, removes its floating-point parameter
and return entries and the rules that consume floating-point storage, and
installs the result as the program-specific `__rea_soft_float` prototype through
a Ghidra specification extension. Deriving it keeps the byte-order-specific
aggregate rules and the hidden struct-return pointer. The script then assigns
that prototype, with dynamic storage, to every non-thunk function and external
function, and to every function-pointer definition, whose declared types use
`float` or `double`. Thunks follow their targets. Types are kept.

The script fails, and writes no report, if the derived prototype still places a
float in an FPU register or any reassigned function does. It records the
function and definition counts last; REA requires that report exactly when the
profile commits the policy and refuses the session otherwise, before serving any
operation. Session Evidence carries the policy and counts as limitations.
Callables without typed float signatures keep Ghidra's default prototype, under
which Ghidra already infers integer-register parameters. Hard-float profiles do
not gain the policy.

### Relocatable objects

`ET_REL` objects, such as Linux kernel modules (`.ko`), are imported by Ghidra's
ELF loader, which assigns each allocated section an analysis address and applies
the object's REL relocations there. Undefined symbols are placed in Ghidra's
`EXTERNAL` block: a thunk for code, a label for data. These addresses are
analysis coordinates, not the addresses a kernel or linker would choose, and
session Evidence says so. `inspect_native_load_image` reports each relocation
with Ghidra's status; HI16 entries report `PARTIAL` because Ghidra applies them
together with their paired LO16. The profile commits the relocatable lane in
`mips_support_lane`: `elf32-rel-o32-arch32r2-standard` for the Release 2
encoding and `elf32-rel-o32-arch32-standard` for the Release 1 encoding.
An explicit soft-float declaration selects the soft-float storage policy.

## Use

With a caller-installed Ghidra and compatible JDK on a supported Linux/macOS host:

```bash
rea analyze /absolute/path/to/mips.elf --provider ghidra --json
rea function /absolute/path/to/mips.elf function_name --provider ghidra --json
```

MCP uses the existing tools, including `open_binary` with an absolute path and
`provider_id: "ghidra"`. No MIPS-specific tool catalog or emulator is introduced.
Inspect instructions, caller relationships and data alongside pseudocode. In
particular, delay-slot semantics are supplied by Ghidra, not reconstructed by
REA's ELF parser.

### Repeatable results

By default Ghidra analyzes on several threads. For MIPS programs the functions
and references it finds then depend on which thread finishes first, so the same
file can list different functions each time it is opened. REA therefore runs
Ghidra's analysis of a newly imported MIPS program on one thread, with Ghidra's
`cpu.core.override` property. This replaces a value set in Ghidra's
`support/launch.properties` for that import. The profile records
`analysis_threads: 1`, and the session fails to open if Ghidra reports another
count. PSP programs get the same limit.

To turn this limit off, ask for more than one thread and restart the server.
Ghidra then uses its own thread count, including any `cpu.core.override` or
`cpu.core.limit` in `launch.properties`:

```bash
export REA_GHIDRA_ANALYZER_OPTIONS='{"MIPS Constant Reference Analyzer":{"Max Threads":2}}'
```

An existing Ghidra project and a restored checkpoint keep the analysis they
already hold.

## Verification

### Executables

The source-owned freestanding fixture is `tests/conformance/c/mips.c`; the
soft-float variant also links `tests/conformance/c/mips-soft-float.c`. The
optional cross-target lane requires a caller-supplied Clang with MIPS targets,
LLD, GNU `readelf`, Ghidra and its compatible JDK; ordinary host-native checks
do not acquire these tools. `REA_MIPS_CLANG` selects Clang and
`REA_MIPS_READELF` selects GNU readelf (for example `greadelf` on macOS).
These are test-time prerequisites, not REA runtime providers.

```bash
GHIDRA_INSTALL_DIR=/absolute/path/to/ghidra npm run verify:ghidra:mips
```

The lane compiles both byte orders with hard-float and soft-float ABIs and never
executes the targets. GNU readelf
independently supplies header/ABI facts and symbol addresses, compared with the
production REA target resolver before provider startup. Its version, bounded
command output and selected tool path are retained in the verification report.
The parser deliberately recognizes only this fixture's GNU output, rejecting
missing, ambiguous or unexpected fields rather than substituting defaults.

Existing public MCP operations check Ghidra's **observed** language/compiler
specification and loaded-file hashes. The source-owned `mips-probe.S` supplies
fixed ADDIU and conditional-branch encodings: verification checks bytes, length,
immediate and direct destination, independent of decompiler variable names.
Global and string bytes are checked at independently reported symbol addresses.
ELF load-image results retain observations even though REA's independent
load-image comparison currently covers DOS, not ELF; this lane checks those
observations and does not relabel the upstream result as verified.

CLI/MCP discovery and decompilation, direct calls, target/profile/Evidence
identity, snapshot round-trip and final process cleanup remain covered.
For both byte orders, the lane also cuts the image one byte before its section
header table, after checking that every program header and payload stays
captured. `open_binary` and the CLI must both refuse that copy before provider
selection as `target_unavailable` with constraint `file_format_rejected`,
naming the declared section-table range and the captured size, and leave it
unchanged. Caller-selected Ghidra heap limits are passed to the lane's CLI and
MCP child workflows.
For soft-float fixtures the lane also checks, through `inspect_native_api`, the
exact parameter and return types and storage of float, double, mixed (pair
alignment and stack spill) and struct-returning functions; that a caller's
decompilation receives every source float constant without FPU inputs,
including an indirect call through a typed function pointer; and that the
snapshot profile and Evidence retain the policy and outcome counts.
Pseudocode presence is a liveness check, not proof of semantic equivalence.
Instruction decoding and reader agreement likewise do not establish runtime,
delay-slot execution or complete floating-point semantics. Assertion regressions
reject incorrect byte order, constants, destinations and loaded identities.
Parser/profile tests are narrower checks, not substitutes for this real-provider
run. Report the actual lanes run and leave unexecuted verification pending.

### Relocatable objects

This lane has its own command and fixture:

```bash
GHIDRA_INSTALL_DIR=/absolute/path/to/ghidra npm run verify:ghidra:mips-relocatable
```

It compiles `tests/conformance/c/mips-relocatable.c` with `-c -G0` in both byte
orders, plus a little-endian soft-float `-mlong-calls` variant matching Linux
module options. GNU readelf independently supplies sections, symbols and REL
entries. For every relocation in an allocated section, the lane reads the
loaded word through `read_bytes` and requires it to encode `S + A`: `S` from
Ghidra's own section placement (`list_segments`) or `EXTERNAL` placement, `A`
from the original file bytes. HI16/LO16 are checked as the effective address
each LO16 forms with each HI16 it resolves, including several HI16s before one
LO16, so a missing signed-low carry fails and a HI16 without a following LO16
fails. The lane also requires matching Ghidra relocation entries and statuses,
section file offsets and sizes, coverage of a shared HI16, a LO16 resolving
several pending HI16s (from an assembly block, since Clang does not emit that
from C), a LO16 carry, external code and data and `R_MIPS_32` words, direct
calls from the entry
function, the relocatable support lane in the snapshot profile, the
relocatable limitation in Evidence and an unchanged source object. The fixture
also calls `powf`, an external whose float prototype comes from Ghidra's C
library archive; every variant must decompile `powf(1.5,2.5)` without FPU
inputs, and the soft-float variant must report that the soft-float prototype
covered it.

### Plain MIPS shared images

```bash
GHIDRA_INSTALL_DIR=/absolute/path/to/ghidra npm run verify:ghidra:mips32-shared
```

It links `tests/conformance/c/mips-shared.c` with `-fPIC -shared` and LLD in
both byte orders, plus a little-endian soft-float variant. Like GNU ld output,
text shares the first segment and PIC calls keep `jalr $25` through the GOT, so
the static call reads a zero-valued local GOT page entry. GNU readelf supplies
the program headers, dynamic tags, dynamic symbols and REL entries. The lane
requires every Ghidra block inside a `PT_LOAD` to agree on one placement offset,
and this lane requires it to be zero, then checks every dynamic relocation and
every non-reserved GOT entry through `read_bytes`: symbol-index-zero REL32 must
equal the original word plus the offset; symbol-bearing REL32 must add the
placed address of the defined symbol, or the `EXTERNAL` block address of an
undefined one; global GOT entries must hold their symbol's placed or `EXTERNAL`
address, or the lazy-binding stub address plus the offset for an imported
function that has one, and local entries their original word plus the offset,
zero included; TLS slots must stay `UNSUPPORTED` with unchanged bytes. The
fixture covers a local, a defined and an undefined REL32 target, imported code
and data, both local GOT page entries, general-dynamic DTPMOD32/DTPREL32 and
initial-exec TPREL32.

It also links the same source as a position-independent executable (`-fPIE -pie`,
with an interpreter and an imported shared library) in both byte orders. The
same relocation and GOT checks apply. GNU readelf must report the PIE flag and
the interpreter, and that fixture covers symbol-index-zero and external REL32,
three local GOT page entries, imports and an imported initial-exec TPREL32. The lane also
requires the entry function to name the static function called through the
zero page entry and the import both through its GOT entry and through its REL32
pointer, and contain no FPU inputs. In a shared library it must also reach
`__tls_get_addr`. The lane checks the committed link base and the shared support
lane in the snapshot, the placement, GOT and TLS limitations in CLI Evidence, and
an unchanged source library.
