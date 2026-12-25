# Headerless raw-binary analysis with Ghidra

Headerless images are covered here. GameCube/Wii DOL images have a header and
use their own format selection; see [GameCube DOL analysis](../ghidra-dol.md).

REA admits a headerless executable when the caller supplies the CPU family and
the address where file offset 0 should be mapped. That interpretation is not
inferred from a `.bin` suffix or from unrecognized bytes. ARM M-profile images
can also name their profile and take their entry from the vector table; see
[ARM M-profile images](#arm-m-profile-images). Images for a processor that no
`architecture` describes can name a Ghidra language instead; see
[Provider languages](#provider-languages).

## Open and inspect

```bash
rea inspect /absolute/path/to/kernel.img --target-format raw-binary --architecture arm --entry-point 0x8000 --provider ghidra --json
rea function /absolute/path/to/kernel.img 0x8000 --target-format raw-binary --architecture arm --entry-point 0x8000 --provider ghidra --json
rea inspect-native-load-image /absolute/path/to/kernel.img --target-format raw-binary --architecture arm --entry-point 0x8000 --provider ghidra --json
```

```json
{
  "name": "open_binary",
  "arguments": {
    "path": "/absolute/path/to/kernel.img",
    "format": "raw-binary",
    "architecture": "arm",
    "entry_point": "0x8000",
    "provider_id": "ghidra"
  }
}
```

The example maps a 32-bit ARM-state image at `0x8000`. For `arm` without
`architecture_variant`, decoding starts at the entry in ARM (A32) state.
For Cortex-M firmware, select the Thumb decoder with `architecture_variant`.
See [ARM M-profile images](#arm-m-profile-images).

`architecture` is one of `x86`, `x86_64`, `arm`, `arm64`, `6502`, `m68k`, or `8051`. `entry_point` is a
hexadecimal address of the form `0x…`. The complete file is mapped starting at
that address, and Ghidra seeds an `entry` function there before auto-analysis.
Raw ARM entries without `architecture_variant` and AArch64 entries must be
4-byte aligned; an ARM entry with an `architecture_variant` must be 2-byte
aligned; m68k entries must be 2-byte aligned; x86, x86_64, 6502 and 8051 entries
may be byte-aligned.
For 6502 and 8051, the entry and complete mapped file must fit within `0x0000..0xffff`;
images that cross the 16-bit boundary are rejected before provider startup.
For m68k, the mapping must fit within `0x0..0xffffffff`.
`open_binary` and an open `binary_session` return the canonical `entry_point`
for raw targets so callers can verify the selected mapping directly.
Omitted `format` keeps header-based detection; architecture and entry without
`format=raw-binary` are rejected.

Ghidra imports a private snapshot with `BinaryLoader` and these generic
languages and compiler specifications. Each family has one fixed byte order:
m68k and 8051 are big-endian and the others are little-endian.

| architecture | language_id           | compiler_spec_id |
| ------------ | --------------------- | ---------------- |
| x86          | `x86:LE:32:default`   | `gcc`            |
| x86_64       | `x86:LE:64:default`   | `gcc`            |
| arm          | `ARM:LE:32:v7`        | `default`        |
| arm64        | `AARCH64:LE:64:v8A`   | `default`        |
| 6502         | `6502:LE:16:default`  | `default`        |
| m68k         | `68000:BE:32:default` | `default`        |
| 8051         | `8051:BE:16:default`  | `default`        |

Compiler specifications select analysis conventions; they do not identify the
original compiler or ABI of a headerless target. Ghidra's x86 languages do not
provide a compiler specification named `default`.

Those settings, the caller-supplied entry, and `language_selection:
caller-supplied` are committed in the analysis profile. A different entry
or architecture is a different profile; snapshots from header-detected targets
do not replay.

The mapped start is independent of Ghidra's program image base, which remains
`0x0` for BinaryLoader. Ghidra may report additional language-defined entry
points, including unmapped ARM vectors. Load-image verification requires the
caller-supplied entry and preserves those other entries as observations.
For 6502, BinaryLoader maps the file before adding its language-defined zero-page
and stack blocks. Conflicting default blocks are skipped; low-address files stay
in the default address space rather than an overlay. Non-conflicting uninitialized
blocks remain observations, not file-backed bytes.
Independent raw verification streams the complete private snapshot digest and
extent with bounded memory and supports cancellation during the read.
It also requires the source-backed block to be initialized, loaded, and
non-overlay in the bound language's default address space. Contradictory mapping
observations are retained with `mismatch`, even when the source hashes agree.

Hopper and IDA refuse raw-binary targets.
[Windows Ghidra P0](windows-ghidra-p0.md#supported-boundary) admits native PE
applications and DLLs, and explicitly selected raw 6502 images. Other raw CPU families
and provider languages remain outside the Windows boundary. Native path admission, private DACLs, Job
Object ownership, immutable snapshots, and the no-mutation policy still apply.

## ARM M-profile images

Cortex-M flash images start with a vector table and run only Thumb code. A dump
read from a device, for example with `st-flash read dump.bin 0x08000000 <size>`,
records neither the address it was read from nor the M profile of the core.
Name both:

```bash
rea inspect /absolute/path/to/dump.bin --target-format raw-binary --architecture arm --architecture-variant armv7-m --base-address 0x08000000 --provider ghidra --json
```

```json
{
  "name": "open_binary",
  "arguments": {
    "path": "/absolute/path/to/dump.bin",
    "format": "raw-binary",
    "architecture": "arm",
    "architecture_variant": "armv7-m",
    "base_address": "0x08000000",
    "provider_id": "ghidra"
  }
}
```

`architecture_variant` names the M profile and selects the Ghidra decoder:

| architecture_variant | Profile            | language_id        | compiler_spec_id |
| -------------------- | ------------------ | ------------------ | ---------------- |
| `armv6-m`            | ARMv6-M            | `ARM:LE:32:Cortex` | `default`        |
| `armv7-m`            | ARMv7-M            | `ARM:LE:32:Cortex` | `default`        |
| `armv7e-m`           | ARMv7E-M           | `ARM:LE:32:Cortex` | `default`        |
| `armv8-m.base`       | ARMv8-M Baseline   | `ARM:LE:32:v8-m`   | `default`        |
| `armv8-m.main`       | ARMv8-M Mainline   | `ARM:LE:32:v8-m`   | `default`        |
| `armv8.1-m.main`     | ARMv8.1-M Mainline | `ARM:LE:32:v8-m`   | `default`        |

`ARM:LE:32:Cortex` is Ghidra's ARMv7 decoder with Thumb as the default state. It
has no ARMv8-M encodings, such as the `MSPLIM` and `PSPLIM` system registers that
v8-M startup code sets, so the v8-M and v8.1-M variants use `ARM:LE:32:v8-m`.
Ghidra 12.2's `ARM.ldefs` lists `armv8.1-m.main` for that language, which also
decodes ARMv8.1-M encodings such as MVE and the low-overhead loops (`wls`, `le`);
the loop branches' flow is wrong, as Limitations describes.
Neither decoder refuses instructions that a smaller profile lacks: `armv6-m`
code is decoded with the ARMv7-M instruction set, and `armv8-m.main` code with
the ARMv8.1-M one.

- `base_address` maps file offset 0 at its own address, and `entry_point` must
  then lie inside the mapped image. It is required with `architecture_variant`;
  without a variant, only `provider_language` admits it. Those are the lanes
  whose verifiers cover a separate base. A dump records neither its load
  address nor where Reset is, and mapping it at the entry would put a vector
  table at Reset; a code fragment that starts at its entry passes that address
  as `base_address`.
- Without `entry_point`, REA reads the vector table at `vector_table_address`, or
  at `base_address` when that is omitted. Word 1 is the Reset handler with bit 0
  set for Thumb state. The vector value is observed, and the entry is derived by
  clearing bit 0. Word 0, the initial stack pointer, is recorded as observed and
  is not validated.
- Use `vector_table_address` when a header precedes the vector table, such as the
  256-byte boot2 stage of an RP2040 image or an MCUboot header. It applies only
  when `entry_point` is omitted. The table, whether named or at the base, must be
  128-byte aligned, as VTOR requires (`TBLOFF` holds address bits 31:7), and it
  must lie inside the mapped image.
- REA refuses a Reset word that is even, that points outside the mapped image or
  into the 8 table bytes it read, or that lies past the end of the file. These
  are `load_selection_rejected` refusals with the observed words in
  `details.diagnostics`: a raw dump has no format they can violate, and the usual
  cause is a wrong `base_address`, `vector_table_address` or variant.
- An explicit `entry_point` must be even. An odd value is a Thumb interworking
  address, such as a word copied from the vector table. REA refuses it instead
  of clearing bit 0; `details.diagnostics` in the error give the even
  `code_address` and suggest omitting `entry_point`.
- Each refusal of a load selection is an `invalid_request` with
  `details.constraint: "load_selection_rejected"` and, when one input is to
  blame, that input in `details.field`, such as `entry_point` for an odd Thumb
  entry. The Reset-word refusals name none.

Before auto-analysis, REA's preparation script requires Ghidra's Thumb context
(`TMode=1`) at the entry and seeds the entry there; `inspect_native_load_image`
attests that context independently. Ghidra imports the file without its
processor-defined labels. `ARMCortex.pspec` names the vector table at
`0x0`-`0x40` and marks every handler slot an entry, reserved slots included, so
at base `0x0` its names would cover the table and the code after it. The load
image attests that the seeded entry is the only one.

`npm run verify:ghidra:cortex-m` checks this lane against real Ghidra 12.2
with source-owned fixtures and LLVM as the decoding oracle; see
[testing lanes](../testing-lanes.md).

### Identity and Evidence

A load whose base is its caller-selected entry and that names no variant is the
same load as before these inputs existed, decided on these resolved values. Its
analysis profile, snapshot target, session reuse and `raw-binary` load image are
unchanged. Any other load decoded by a family (for a provider language, see
[Identity of a provider language](#identity-of-a-provider-language)):

- reports `base_address`, `architecture_variant` and, when Reset was read from
  the vector table, `vector_table_address` in `open_binary` and
  `binary_session`;
- commits `raw_load` (`version: 1`) to its analysis profile and snapshot target:
  the base, the variant, the vector table that Reset was read from, and the
  entry's address, instruction set, `role` and `basis`;
- returns the `segments` load image (`layout: "segments"`, `version: 1`): one
  segment backed by the whole file at the base, one entry with its `isa_mode`,
  `role` and `basis`, and, when the basis is the vector table, `vector_table`
  with the table address and the two words read from it, as full-width 32-bit
  words such as `0x080001c5`; the entry holds the canonical code address.

An entry's `role` names its function: `entry` for an entry the caller named,
`reset` for the Reset handler. Its `basis` records how REA chose it: `caller`
or `vector-table`. Ghidra names the function it seeds there `entry` whatever
the role, as its loaders name a program entry; the role, not that name, says
which handler it is.

Identity has two levels:

- Coordinate identity (`function_coordinate_context`) covers only resolved
  values that move coordinates: the decoder, the base, and the entry's decode
  context. Every entry of one image at one base gets the same coordinate
  context, so functions found from a caller-named entry and from Reset compare.
  A legacy load maps file offset 0 at its entry, so there the entry address is
  the base.
- Session and snapshot identity also cover the provenance that results report:
  `raw_load` adds the variant, the vector-table address, and the entry's role
  and basis. The vector words need no place of their own: they are the file
  bytes at the table address, which the file digest and the base fix. A reused
  session never reports a basis or vector words that the current request did
  not produce.

Neither level covers spellings: `0x08000000` and `0x8000000` are the same base,
an omitted `vector_table_address` equals an explicit one at the base, and REA
reports canonical addresses only. No result retains the spelling a caller used
yet. A caller that needs its spelling keeps its own request: an MCP client
already holds its arguments, and a CLI caller can save its command beside the
Evidence it writes, together with its `evidence_id`.

These inputs leave a load without them exactly as REA loaded it before: its
analysis profile inputs, snapshot target and `raw-binary` load image are
unchanged, so its saved load images stay readable. Snapshots still follow the
[producer rule](ghidra-provider.md#admitted-function-analysis-semantics): every
analysis profile commits to the REA release and its packaged bridge scripts, so
a snapshot that an earlier REA release saved is refused after an upgrade, with
or without these inputs. Open the target again and save a fresh snapshot. A
snapshot of a load that uses these inputs also has a different analysis profile,
so REA versions without these inputs cannot replay it.

## Provider languages

Some raw images use a processor that no `architecture` describes, such as
SuperH-4, the 6809, or a processor that a community SLEIGH module adds to
Ghidra. For these images, name the Ghidra language directly:

```bash
rea inspect /absolute/path/to/firmware.bin --target-format raw-binary --ghidra-language-id SuperH4:LE:32:default --ghidra-compiler-spec-id default --base-address 0x8c000000 --entry-point 0x8c000010 --provider ghidra --json
```

```json
{
  "name": "open_binary",
  "arguments": {
    "path": "/absolute/path/to/firmware.bin",
    "format": "raw-binary",
    "provider_language": {
      "provider": "ghidra",
      "language_id": "SuperH4:LE:32:default",
      "compiler_spec_id": "default"
    },
    "base_address": "0x8c000000",
    "entry_point": "0x8c000010",
    "provider_id": "ghidra"
  }
}
```

This is an expert override. REA checks that the language exists and that the
image fits it, but REA does not verify that the language decodes the image
correctly. Results say so: the target summary reports `architecture: null` and
`provider_language` with `verification: "unverified"`, and every result
carries a limitation that says so. In an MCP session, results link the
retained session-context Evidence that states it, as for other session-wide
Ghidra limitations.

- `provider_language` replaces `architecture` and `architecture_variant`. REA
  refuses either input beside it.
- `provider_id` must select the provider that `provider_language` names.
  Automatic selection refuses it. On the CLI, `--ghidra-language-id` and
  `--ghidra-compiler-spec-id` together are the Ghidra `provider_language`, and
  `--provider ghidra` is still required.
- `entry_point` is required. `base_address` can map file offset 0 at its own
  address; the entry must then lie inside the mapped image.
  `vector_table_address` applies only with `architecture_variant`.
- REA does not check entry alignment. The language's decoder decides whether
  the code at the entry decodes; if it does not, the import fails.
- Ghidra imports the file without its processor-defined labels, and the load
  image requires the seeded entry to be the only external entry.
- `REA_GHIDRA_LANGUAGE_ID` still does not apply to raw targets: the language
  belongs to one target, not to the process.
- Windows Ghidra P0 does not admit provider languages.

Before Ghidra starts, REA reads the installation's language catalog: the
`.ldefs` files that Ghidra 12.2 finds in the installation's modules. A module
is a folder with a `Module.manifest` file, up to three levels below the
installation's `Ghidra` or `GPL` folder, for example `Ghidra/Processors/x86`
or `Ghidra/Extensions/<name>`. Ghidra searches the module's `data` folder at
any depth. It skips the folder names that it excludes (such as `test` and
`src`) and the names that the manifest lists as `DATA SEARCH IGNORE DIR`. It
also skips the AppleDouble `._` files that macOS adds when it copies or
archives files.

REA does not read modules in Ghidra's user settings `Extensions` folder, where
Ghidra's GUI installs extensions, because REA starts Ghidra with private
settings. To use such a module, copy its folder, with its `Module.manifest`,
into the installation's `Ghidra/Extensions` folder.

REA refuses the request unless all of these are true:

- Exactly one `.ldefs` entry defines the language ID, and the entry declares
  the compiler spec. REA reads every `.ldefs` and `Module.manifest` file up
  to 4 MiB. A larger `.ldefs` file, or the `.ldefs` files of a module whose
  manifest is larger, are not examined and could define the same ID, so REA
  refuses the request.
- The `.sla`, `.pspec` and `.cspec` files that the entry names exist beside its
  `.ldefs` file. REA refuses a missing `.sla`, because Ghidra would compile it
  into its installation when it loads the language. REA reads a `.pspec` or
  `.cspec` file up to 4 MiB, and a `.sla` file up to 16 MiB, the largest that
  Ghidra loads.

REA writes nothing to the installation, but Ghidra 12.2 does when the analysis
user can write it. Loading a language leaves an empty `<language>.sla.lock` file
beside its `.sla`. Ghidra also recompiles, in place, a `.sla` that is older than
its `.slaspec` or an included `.sinc` file, or that has an older format version.
REA then refuses the request, because the `.sla` no longer matches the digest it
committed. Make the installation read-only to the analysis user to prevent both:
Ghidra then neither locks nor compiles there.

- The mapped image fits in the address size that the entry declares (`size`).

These are `load_selection_rejected` refusals. A catalog refusal names
`provider_language` in `details.field`; an image that does not fit names no
field, because the language or the base may be the wrong one.

Some catalog refusals cannot be fixed by a different argument alone, so
`remediation.action` names the fix and `details.diagnostics` gives the
folders and files:

| Refusal                           | Fix in `remediation.action`                                                                                                              |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| No module defines the ID          | Copy the module into the installation's `Ghidra/Extensions` folder.                                                                      |
| More than one module defines it   | Remove all but one of the modules.                                                                                                       |
| The `.sla` file is missing        | Compile it with Ghidra's `support/sleigh`, when its `.slaspec` is beside the `.ldefs` file; otherwise install a module that includes it. |
| A `.pspec` or `.cspec` is missing | Install the complete module.                                                                                                             |

Each also allows another language.

A definition file that is larger than its read limit gives a
`resource_constraint` refusal instead. `details.refusal` names the fixed
allowance, its `limit` in bytes and the recovery. `details.diagnostics` gives
the file's `path` and `role`, or for `.ldefs` and `Module.manifest` files the
number that REA did not examine. This release has no setting that raises these
limits.

Ghidra starts with the first analysis call. After it imports the file and
before analysis, REA's preparation script refuses the import unless all of
these are true, and a refused import fails that call:

- The language that Ghidra loaded resolves to the same `.ldefs`, `.sla`,
  `.pspec` and `.cspec` bytes that REA read. When Ghidra can write a stale or
  old-format `.sla`, Ghidra recompiles it as it loads the language. The bytes
  then differ, so the import is refused, and the next open reads the new
  definition.
- The language's default address space is byte-addressed and has the declared
  size.
- The default address space is the language's only loaded memory space.

So REA's claims for a provider language are limited to byte-addressed,
single-space targets. Of the 177 languages that Ghidra 12.2 lists, deprecated ones excluded, 128 meet
these conditions. The count was taken on Ghidra 12.1.4; 12.2 lists the same
languages, and the only definitions it changes (AARCH64, PowerPC and x86)
declare the same address spaces. The others include Harvard processors such as
AVR8, 8051 (open 8051 code with `architecture: "8051"` instead) and PIC;
processors with a second loaded space, such as Z80 and 8085 (`io`), RISC-V
(`csreg`) and V850 (`sysreg`); and languages whose default space differs from
their declared size, such as x86 real mode and M16C.

`npm run verify:ghidra:provider-language` checks this lane against real Ghidra
12.2; see [testing](../development/testing.md).

### Identity of a provider language

A community module can change in place under the same language ID. So a
provider-language load is identified by the language ID, the compiler spec,
and the SHA-256 digests of the four definition files:

| File    | Source                                             |
| ------- | -------------------------------------------------- |
| `ldefs` | the .ldefs document that declares the language     |
| `sla`   | the compiled SLEIGH file that slafile names        |
| `pspec` | the processor spec that processorspec names        |
| `cspec` | the compiler spec that the selected compiler names |

- Session and snapshot identity: `raw_load` `version: 2` holds the base,
  `provider_language` (`provider: "ghidra"`, `language_id` and
  `compiler_spec_id`) and the caller's entry. It has no variant, vector table or instruction set. Family
  loads keep `version: 1`, and a load equivalent to one from before
  `base_address` keeps no `raw_load`. REA versions that read only `version: 1`
  refuse these snapshots.
- The analysis profile commits `language_selection:
  "caller-provider-language"` and `language_definition` (`version: 1`):
  `root`, the folder that the file paths are relative to; the declared address
  size; and, for each file, its path in that folder and its SHA-256. In this
  release `root` is always `installation`, the Ghidra installation folder.
  Another folder, such as Ghidra's user settings folder, would be a new `root`
  value, not a new `version`; readers refuse a value that they do not know.
- Function coordinates are keyed by the base and the provider language, as a
  variant load's are by its base and variant, so `compare_functions` matches
  every entry of one image. `function_coordinate_context` adds the four
  digests, because a changed decoder can move function boundaries under the
  same ID.

A change to any of the four files changes the analysis profile. Sessions,
snapshots and function coordinates from the old definition then do not match
the new one.

The load image is the `segments` shape at `version: 2`: `architecture: null`,
the selected `language_id` and `compiler_spec_id`, one segment, and the
caller's entry, with no variant, vector table or instruction set. REA versions
that read only `version: 1` refuse it. Its `status: "verified"` covers the
import of the selected language, not that the language decodes the image.

## NMOS 6502

```bash
rea function /absolute/path/to/image.bin 0x8001 --target-format raw-binary --architecture 6502 --entry-point 0x8001 --provider ghidra --json
rea inspect-native-load-image /absolute/path/to/image.bin --target-format raw-binary --architecture 6502 --entry-point 0x8001 --provider ghidra --json
```

Select only headerless NMOS 6502 code with a known entry at file offset 0.
The built-in Ghidra processor supplies static instructions, functions,
pseudocode, and references. Evidence preserves `architecture: "6502"`, the
selected language, entry, file digest, and verified source mapping. Register and
calling conventions are analysis conventions, not a recovered source ABI.

This lane does not interpret iNES headers, cartridge mappers, bank switching,
or other console-specific memory layouts. 65C02 and 65816 programs need different
processor semantics and are not admitted as those variants. REA does not infer
the CPU from the file suffix, guess the reset vector, or emulate the target.

`npm run verify:ghidra:6502` assembles and links the source-owned fixture with
`ca65` and `ld65` (tested from cc65 tag `V2.19`, whose tools report `V2.18`).
Set `REA_CA65` and `REA_LD65` to explicit executable paths if needed. The lane
checks real CLI/MCP load-image parity, mapped bytes, decoded calls, decompilation,
invalid mappings, unchanged source bytes and runtime cleanup.
Low-memory checks include a file spanning the zero-page/stack boundary at `0xff`
and a complete 64-KiB image at `0x0`, with verified default-space mappings through
both CLI and MCP. On Windows, the lane also checks that a caller-selected
junction path is rejected at snapshot admission through CLI and MCP, with
unchanged source bytes and complete runtime cleanup. Windows requires the
matching native addon; the POSIX provider path has not been exercised by the
Windows run.

## Motorola 68000

```bash
rea function /absolute/path/to/image.bin 0x1000 --target-format raw-binary --architecture m68k --entry-point 0x1000 --provider ghidra --json
rea inspect-native-load-image /absolute/path/to/image.bin --target-format raw-binary --architecture m68k --entry-point 0x1000 --provider ghidra --json
```

Select only headerless big-endian 68000-family code with a known, even entry at
file offset 0. Ghidra's `68000:BE:32:default` language decodes the 68040
superset in the 32-bit `ram` address space. Instructions that a real MC68000
would not execute are therefore not rejected, and 68020, 68030, CPU32, and
ColdFire programs are not admitted as those variants. Addresses are not masked
to the MC68000 24-bit bus. Evidence preserves `architecture: "m68k"`, the
selected language, entry, file digest, and verified source mapping. Register and
calling conventions are analysis conventions, not a recovered source ABI.

This lane does not interpret Amiga hunks, Atari ST, or other container headers,
cartridge or console memory maps, or bank switching. REA does not read the
initial stack pointer and reset vector from the first eight bytes; select the
entry explicitly. Windows Ghidra P0 does not admit m68k.

`npm run verify:ghidra:m68k` uses a source-owned 22-byte fixture written as
annotated hex in the verifier, so it needs no assembler. The lane checks real
CLI/MCP load-image parity, mapped bytes, a decoded call, decompilation by address
and file offset, misaligned and out-of-range mappings, unchanged source bytes and
runtime cleanup. It passed on Ghidra 12.2 with JDK 25 on macOS arm64; Linux has
not been exercised.

## Intel 8051 (MCS-51)

```bash
rea inspect /absolute/path/to/bank03.bin --target-format raw-binary --architecture 8051 --entry-point 0x0 --provider ghidra --json
rea decompile /absolute/path/to/bank03.bin 0x1000 --target-format raw-binary --architecture 8051 --entry-point 0x0 --provider ghidra --json
```

Select headerless classic 8051 code mapped into the 16-bit `CODE` space.
Ghidra's `8051:BE:16:default` language places the file in `CODE` and adds its
processor-defined `REG_BANK_1`…`REG_BANK_4`, `INTMEM` and `SFR` blocks, plus
bit-mapped `BITS` and `SFR-BITS` blocks, as uninitialized observations. No
external RAM block is created: references to external data appear as `EXTMEM`
addresses, but their bytes are not readable. The 80251, 80390, MX51 and CIP-51
variants are not selectable.
Evidence preserves `architecture: "8051"`, the selected language, entry, file
digest and verified source mapping.

The lane loads one image of at most 64 KiB, mapped from the entry address.
REA does not model a bank register, overlay spaces or cross-bank calls, so a
banked image is opened one bank at a time after splitting it into bank-sized
files. When each bank is a complete 64 KiB code image, open it at `0x0`. When
banks share a common area and switch only a window (for example 32 KiB pages
at `0x8000`), open the bank file at the window address; the common area is a
separate target. The entry byte must decode as an instruction, since the lane
seeds an `entry` function there. Auto-analysis starts at that entry only, so
code reached through bank-switch thunks or Keil C51 `?C?CCASE` switch tables
is not discovered. Supply known entries through `REA_GHIDRA_SEED_FILE`.
Windows Ghidra P0 does not admit 8051.

There is no source-owned `verify:ghidra:8051` lane yet.

## Limitations

- Headers are not discovered from file bytes. REA does not guess load
  addresses, profiles, vector-table locations, or memory maps during
  `open_binary`; use
  [`inspect_firmware_architecture_candidates`](../guides/firmware/firmware-architecture-candidates.md)
  to inspect ranked CPU, endianness, and Cortex-M base-address candidates
  offline first.
- Big-endian ARM is not a family; m68k and 8051 are the big-endian families.
  `architecture_variant` names only the ARM M profiles, so other processors of a
  family, such as the 65C02 or ColdFire, have no family or variant. A provider
  language can select a Ghidra language for them, unverified.
- An M-profile load maps one segment: the file at its base. SRAM, peripheral and
  system blocks are not created, and only the Reset vector is read. Ghidra's
  processor-defined vector labels are not applied, so other vectors are neither
  entries nor labels; use
  [`inspect_firmware_vector_table`](../guides/firmware/firmware-vector-tables.md)
  to decode the full vector table and optional CMSIS-SVD IRQ names offline.
  Floating-point state, TrustZone and device memory maps are not modelled.
- Ghidra 12.2, like 12.1.4, decodes the ARMv8.1-M low-overhead-loop branches
  `wls` and `le` with the right mnemonics, but not their flow. In the verifier's Cortex-M55
  image, `wls` branched 2 bytes short of its target, `le` branched 4 bytes past
  the loop start, and `le` had no fall-through. Code after such a loop may be
  left undisassembled; `armv8.1-m.main` results say so.
- Reset vectors, memory-mapped I/O, and firmware boot sequences are not
  emulated.
- Independent load-image verification covers source identity, mapped file
  bytes, the bound language, and the caller-supplied entry. Original bytes
  stay unchanged.
