# 32-bit ARM ELF analysis through Ghidra

REA analyzes 32-bit ARM ELF with Ghidra. The ARMv7-A hard-float
`ET_EXEC` lane from [#1745](https://github.com/morluto/rea/issues/1745)
uses a pinned decoder to handle ARM and Thumb-2 interworking.

## Admission boundary

REA preserves ELF class, byte order, `e_type`, raw `e_flags`, whether the file
declares a `PT_INTERP` segment inside its bounds, and inspected
`.ARM.attributes`.
The supported little-endian ELF32 shapes are:

| ELF shape                                                                           | Ghidra import language                       |
| ----------------------------------------------------------------------------------- | -------------------------------------------- |
| EABI5 hard-float ARMv7-A `ET_EXEC`                                                  | Pinned `ARM:LE:32:v7`, default compiler spec |
| EABI5 hard-float ARMv7-A `ET_DYN`                                                   | Header-selected                              |
| EABI5 soft-float ARMv5TE or ARMv5TEJ, no Application profile, `ET_EXEC` or `ET_DYN` | Header-selected                              |
| EABI5 soft-float ARMv7-A, `ET_EXEC` or `ET_DYN`                                     | Header-selected                              |
| EABI4 `ET_EXEC`                                                                     | Header-selected                              |
| EABI5 ARMv7-A with neither float flag                                               | Header-selected, base float convention       |

`ET_DYN` covers position-independent programs and shared libraries. Ghidra
places them at its own base address, not at the address a device's loader picks.

The ARMv7-A cases require the ARMv7 Application profile. The soft-float
ARMv5TE and ARMv5TEJ row requires no `Tag_CPU_arch_profile` declaration or the
NUL `Not Applicable` profile. The soft-float flag also covers builds that use
VFP instructions but pass floating-point values in integer registers
(`-mfloat-abi=softfp`).

EABI5 ARMv7-A images may declare hardware divide (`Tag_DIV_use=2`) and the
TrustZone and virtualization extensions (`Tag_Virtualization_use` 1 to 3), as
compilers do for Cortex-A7 and Cortex-A15. Both Ghidra languages above decode
those instructions. Elsewhere these declarations still require separate
verification, as does nonzero `Tag_T2EE_use` everywhere. Big-endian
and BE8 images and conflicting float ABI flags are refused. Relocatable objects
are refused outside the last row, which is
[described below](#files-with-neither-float-flag). An unexamined attributes
declaration also prevents admission. REA bounds attributes inspection and refuses
declaration ranges that overlap the ELF, section, or program headers.
The interpreter declaration is a load-shape fact.
REA performs static analysis of the ELF in a temporary project.

## Pinned import language

For the hard-float ARMv7-A ET_EXEC shape, REA pins `-processor ARM:LE:32:v7` with the default
compiler spec and checks the bridge-reported `language_id` after import, the
same mechanism the DOS lanes use. On a fresh open, an explicit `REA_GHIDRA_LANGUAGE_ID` selects a configured
profile, with `REA_GHIDRA_COMPILER_SPEC_ID` when supplied. If a target already has
a pinned profile, reopen it to resolve a new profile after changing the
environment override.

The profile records `elf32-exec-le-eabi5-v7-pinned` for the pinned import or
`elf32-le-header-selected` for the compatibility cases. It includes the
raw header facts and declared float ABI. Ghidra's compiler specification
supplies the calling-convention model. For soft-float images that model places
typed `float` and `double` parameters and return values in VFP registers, while
the program passes them in integer registers. Session Evidence says so.

## Files with neither float flag

Older GNU linkers, such as ld 2.21.1, set neither `EF_ARM_ABI_FLOAT_SOFT` nor
`EF_ARM_ABI_FLOAT_HARD`. For executables and shared libraries, the
[Arm ELF specification](https://github.com/ARM-software/abi-aa/blob/main/aaelf32/aaelf32.rst)
says that two clear flags imply the base procedure-call standard, in which
`float` and `double` travel in core registers. Relocatable objects do not use
these flags; for them, an omitted
[`Tag_ABI_VFP_args`](https://github.com/ARM-software/abi-aa/blob/main/addenda32/addenda32.rst)
means the same convention. REA accepts these ARMv7-A files as `ET_REL`, `ET_EXEC` or
`ET_DYN`, with or without `PT_INTERP`. It refuses them when `Tag_ABI_VFP_args`
is nonzero.

Ghidra's default ARM prototype expects typed `float` and `double` values in VFP
registers. The file's default does not settle every function either: one built
with `pcs("aapcs-vfp")` uses VFP registers, and GCC 8.3 and Clang 18 do the same
for some `static` functions of a `softfp` build. Ghidra records neither
convention. It leaves a typed function unlabeled or labels it `__stdcall`, its
own default.

After a fresh import's analysis, REA therefore reads the code of each typed
function that `__stdcall` and `__stdcall_softfp` would give different storage.
It assigns `__stdcall_softfp` when the code reads parameters from registers that
only this prototype uses, or when only such registers can hold the result. That
also replaces storage Ghidra took from debug information. Every other function
keeps what Ghidra recorded:

- A function that uses VFP registers.
- A function whose code does not decide, for example because it ignores its
  `double` parameter, returns it unchanged, only passes it on or leaves a value
  in both kinds of result register. Its storage can be wrong.
- A C++ method. Ghidra's `__thiscall` places `float` and `double` values in VFP
  registers.
- A function without a signature. The decompiler finds its registers in the code.

One pattern still misleads this check. A VFP function that returns a callee's
result unchanged and leaves loop counters or other unread values in the base
result registers gets the base prototype.

Imported functions with a known signature and function types have no code to
read. They get `__stdcall_softfp`, the file's default, unless a type is named
after a function that kept its convention. When a signature is supplied during
the session for a function without a convention, REA assigns `__stdcall_softfp`
unless the code uses VFP registers. Conventions named in supplied signatures and
types are kept.

The profile records `elf32-le-eabi5-v7-base-float` and
`softfp-prototype-v1`. In existing-project mode (`REA_GHIDRA_PROJECT_PATH`), REA
reads the project as the caller left it and reports that as a limitation.

## Verification

`npm run verify:ghidra:arm` builds a source-owned freestanding fixture with
Clang (`arm-linux-gnueabihf`, ARMv7-A, hard float, linked with `lld`)
containing both an ARM-mode probe and a Thumb-2 interworked probe with fixed
reviewable encodings, checks REA's ELF interpretation against GNU readelf
(with the attributes-stripped refusal variant built by `llvm-objcopy`,
GNU `objcopy` when it can read ARM input, or a built-in ELF section-header
neutralizer when neither can), asserts the pinned language after import, decodes both
instruction-set states, walks a snapshot round-trip, and proves typed
refusals for EABI3, BE8, v8-A, Realtime-profile, and stripped
attributes variants plus CLI/MCP parity. The same check decompiles a
freestanding function in source-owned hard-float PIE, soft-float ARMv5TE,
soft-float ARMv5TEJ PIE and `softfp` ARMv7-A PIE fixtures, three shared
libraries (soft-float ARMv5TEJ, `softfp` and hard-float ARMv7-A), plus an EABI4
header variant of the ARMv5TE program. For the ARMv7-A PIE and a hard-float `ET_EXEC` built
for Cortex-A7, it also requires ARM `sdiv` and Thumb-2 `udiv` to decompile as
divisions, and `hvc` and `smc` to decode. It also decompiles a function with a
`float` parameter in objects, an executable and a shared library with neither
float flag. In two of these objects, with and without debug information, it
compares the convention and storage of base and VFP functions as Ghidra imported
them with those after REA's assignment. No third-party binary is analyzed
and no target code is executed. The build tools can be redirected with
`REA_ARM_CLANG` and `REA_ARM_READELF`; `REA_ARM_OBJCOPY` is optional and, when
set, is the only objcopy tried: its failure fails the lane. Without it, the
objcopy candidate is selected by performing the strip, not by asking for its
version, so a GNU objcopy built without the ARM target falls through instead of
failing the lane. The verification report records which tool built the variant.
