# 32-bit ARM ELF analysis through Ghidra

REA analyzes 32-bit ARM ELF with Ghidra. The ARMv7-A hard-float
`ET_EXEC` lane from [#1745](https://github.com/morluto/rea/issues/1745)
uses a pinned decoder to handle ARM and Thumb-2 interworking.
For [ARMv7-M executables](#armv7-m-executables), REA selects a Thumb decoder.

## Admission boundary

REA preserves ELF class, byte order, `e_type`, raw `e_flags`, a validated
`PT_INTERP` declaration when present, and inspected `.ARM.attributes`.
The supported little-endian ELF32 shapes are:

| ELF shape                                                 | Ghidra import language                           |
| --------------------------------------------------------- | ------------------------------------------------ |
| EABI5 soft-float ARMv7-M `ET_EXEC` without `PT_INTERP`    | Pinned `ARM:LE:32:Cortex`, default compiler spec |
| EABI5 hard-float ARMv7-A `ET_EXEC`                        | Pinned `ARM:LE:32:v7`, default compiler spec     |
| EABI5 hard-float ARMv7-A `ET_DYN` with `PT_INTERP`        | Header-selected                                  |
| EABI5 soft-float ARMv5TE `ET_EXEC`, profile absent or NUL | Header-selected                                  |
| EABI4 `ET_EXEC`                                           | Header-selected                                  |

The ARMv7-A cases require the ARMv7 Application profile. The soft-float
ARMv5TE `ET_EXEC` row requires no `Tag_CPU_arch_profile` declaration or the
NUL `Not Applicable` profile. REA refuses an Application profile for this
ARMv5TE import. For a refusal, compare the ELF attributes from
`readelf -A` with the intended build. The Ghidra entry in
`details.rejections` names the conflicting profile.

Declarations of `Tag_DIV_use=2`, nonzero `Tag_T2EE_use`, or nonzero
`Tag_Virtualization_use` still require separate verification. Big-endian
and BE8 images, relocatable objects, `ET_DYN` without `PT_INTERP`, and
conflicting float ABI flags are refused. An unexamined attributes declaration
also prevents admission. REA bounds attributes inspection and refuses
declaration ranges that overlap the ELF, section, or program headers.
The interpreter declaration is a load-shape fact.
REA performs static analysis of the ELF in a temporary project.

## ARMv7-M executables

Use a fresh project and leave `REA_GHIDRA_LANGUAGE_ID` and
`REA_GHIDRA_COMPILER_SPEC_ID` unset. REA refuses even a matching override
for this import. The ELF must declare EABI5 with only the soft-float flag,
v7 and the Microcontroller profile, and file-level Thumb-2 use.
A missing `Tag_ARM_ISA_use` can take the default zero when no section or
symbol supplies it. REA refuses disabled defaults, conflicting declarations,
floating-point or SIMD instruction use, VFP argument passing, and explicit
divide, ThumbEE or virtualization tags. Other M-profile architectures,
including ARMv7E-M, require separate verification.

The profile records `elf32-exec-le-eabi5-v7-m-pinned`, suppresses processor
labels, and retains bit 0 of the original ELF entry in `arm_elf.declared_entry`.
For example, entry `0x8000049` refers to Thumb code at byte `0x8000048`.
The Reset vector may point elsewhere. If the vector bytes and placement are
known, inspect the [vector table](../guides/firmware/firmware-vector-tables.md)
in a flat image with `base_address` set to the address of its first byte.
Check whether the listing covers the destination.
An ELF entry alone cannot establish where hardware starts.

## Pinned import language

For the hard-float ARMv7-A ET_EXEC shape, REA pins `-processor ARM:LE:32:v7` with the default
compiler spec and checks the bridge-reported `language_id` after import, the
same mechanism the DOS lanes use. On a fresh open, an explicit `REA_GHIDRA_LANGUAGE_ID` selects a configured
profile, with `REA_GHIDRA_COMPILER_SPEC_ID` when supplied. If a target already has
a pinned profile, reopen it to resolve a new profile after changing the
environment override.

The ARMv7-A profile records `elf32-exec-le-eabi5-v7-pinned` for the pinned import or
`elf32-le-header-selected` for the compatibility cases. It includes the
raw header facts and declared float ABI. Ghidra's compiler specification
supplies the calling-convention model.

## Verification

`npm run verify:ghidra:arm` builds a Cortex-M3 ELF, checks the original
Thumb entry against the Ghidra listing, checks the instruction state
and compares the CLI and MCP procedure lists. It checks that opening the ARMv7-A ELF
with the Cortex-M3 snapshot fails. The CLI then reads the saved procedure
list with its original Evidence ID. MCP returns the same entry instruction
in a new Evidence record that links to the original and identifies the
snapshot as its source.

It also builds a source-owned freestanding fixture with
Clang (`arm-linux-gnueabihf`, ARMv7-A, hard float, linked with `lld`)
containing both an ARM-mode probe and a Thumb-2 interworked probe with fixed
reviewable encodings, checks REA's ELF interpretation against GNU readelf
(with the attributes-stripped refusal variant built by `llvm-objcopy`,
GNU `objcopy` when it can read ARM input, or a built-in ELF section-header
neutralizer when neither can), asserts the pinned language after import, decodes both
instruction-set states, walks a snapshot round-trip, and proves typed
refusals for EABI3, BE8, v8-A, Realtime-profile, and stripped
attributes variants plus CLI/MCP parity. It also checks that a soft-float
ARMv5TE executable with an Application profile gets a profile-specific
refusal. The same check decompiles a
freestanding function in source-owned hard-float PIE and soft-float ARMv5TE
fixtures, plus an EABI4 header variant of the latter. No third-party binary is analyzed
and no target code is executed. The build tools can be redirected with
`REA_ARM_CLANG` and `REA_ARM_READELF`; `REA_ARM_OBJCOPY` is optional and, when
set, is the only objcopy tried: its failure fails the lane. Without it, the
objcopy candidate is selected by performing the strip, not by asking for its
version, so a GNU objcopy built without the ARM target falls through instead of
failing the lane. The verification report records which tool built the variant.
