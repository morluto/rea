# Firmware CPU architecture and load-base candidates

`inspect_firmware_architecture_candidates` /
`rea inspect-firmware-architecture-candidates` inspects one local firmware blob,
flash dump, or container image and returns ranked CPU family, word-size,
byte-order, and ARM M-profile load-base candidates without opening a
disassembler session or changing [`open_binary`](../../providers/raw-binary.md)'s
explicit-choice contract.

```sh
rea inspect-firmware-architecture-candidates /artifacts/firmware.bin --json
rea inspect-firmware-architecture-candidates /artifacts/flash.bin --max-scan-bytes 8388608 --json
```

```json
{
  "name": "inspect_firmware_architecture_candidates",
  "arguments": {
    "path": "/artifacts/firmware.bin"
  }
}
```

## Detectors and confidence classes

Every call runs six static byte detectors over the examined prefix
(`min(file_size, max_scan_bytes)`) and records each detector's coverage in
`detectors`:

| Detector                       | Confidence | What it establishes                                                                                                                                                                                       |
| ------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `embedded-elf-census`          | `observed` | Validates `0x7f 'E' 'L' 'F'` fixed headers (`EI_CLASS`, `EI_DATA`, `EI_VERSION`, `e_type`, `e_machine`) and tallies CPU families                                                                          |
| `uimage-header`                | `derived`  | Validates U-Boot `0x27051956` headers and header CRC32 (`image_check_hcrc`), retaining raw `ih_arch` beside its U-Boot `include/image.h` name                                                             |
| `esp-image-header`             | `derived`  | Recognizes an ESP-IDF image header at offset 0 or a ROM bootloader offset and maps its `chip_id` to Xtensa or RISC-V through the ESP-IDF chip table                                                       |
| `cortex-m-vector-table`        | `inferred` | Checks M-profile vector tables at every 32 bytes (`initial_sp` in SRAM, odd Thumb Reset and exception handlers in the Reset region or in RAM, reserved slots zero or a Thumb handler in the Reset region) |
| `instruction-signature-census` | `inferred` | Counts aligned prologue and return encodings across `arm64`, `arm` (A32 and Thumb), `mips` (LE/BE), `powerpc` (BE), `riscv`, `x86_64`, and `x86`                                                          |
| `elf-dynamic-table`            | `derived`  | Finds an ELF dynamic table left in a headerless image and the load base under which its symbol and string tables decode; it does not name a CPU                                                           |

- **ESP-IDF images**: the header names the chip and entry point. Segments
  load at their own addresses, so the candidate proposes no single base;
  `inspect_artifact` reports the segments, partition table and chip facts.
- **U-Boot `uImage` addresses**: `load_address` and `entry_point` are declared
  header facts for the payload following the 64-byte header (possibly compressed
  per `ih_comp_name`), never a file-offset-0 mapping of the input file.
- **Embedded ELF consensus**: `elf_census.consensus` reports `unanimous`,
  `majority` (strictly above half of validated headers), `mixed`, or `absent`
  across all `distinct_buckets`, retaining the top 32 buckets inline in
  `tallies` with `omitted_tallies` for any remainder. When no strict majority
  exists, `consensus` stays `mixed` with a bounded limitation rather than
  picking a winner. ILP32 64-bit ABIs such as x32 (`ELFCLASS32` + `EM_X86_64`)
  keep `elf_class: 32` in `tallies` while deriving a 64-bit instruction decoder.
- **Cortex-M load-base candidates**: `load_base_candidates` lists each M-profile
  vector table with its candidate `base_address`, `vector_table_address`,
  `initial_sp`, and `reset_code_address`. `basis` says how REA chose the base:
  - `function-pointers`: a program names its own functions by address. REA counts,
    for every 32-byte step, how many possible code pointers in the examined bytes
    land on a function start (`push` with `lr`). The bases that stand out have at
    least 8 matches and at least twice as many as the bases below them. A file with
    several programs can have several. A table gets such a base only when all of
    these hold for exactly one: its Reset and at least 80% of its handlers land on
    code, its own address is in the same memory region and 128-byte aligned (a
    file's only table may be unaligned), and the code belongs to this table's
    program. Another table between it and its Reset can mean that the code is
    another revision's. Any table there whose Reset is in the same memory region
    counts, and so does a damaged one that keeps its stack pointer, the same Reset
    and its HardFault entry. REA then accepts the base only when the bytes before
    that second table support it on their own: at least 8 pointers stored there land
    on function starts there, and at least twice as many as at any of the 32 nearest
    bases.
    `function_pointers` gives the matches, and the most that any other base has. This finds firmware that starts after a bootloader or
    a SoftDevice, such as `0x8004000` or `0x26000`, or behind an update header.
  - `standard-flash-window` or `page-aligned-minimum-handler`: the pointers and
    the handlers do not agree on one base, so REA reports the first common address
    that fits. `function_pointers` is `null` and the note calls the address a
    guess. Confirm it from device or build information before relying on absolute
    references. Only tables in the first 64 KiB, at an offset that is a multiple
    of 128, get a guess, and never one that puts Reset on blank bytes.

  Tables with counts come first. All counts come from the examined bytes, so raise
  `max_scan_bytes` when the file is longer. REA cannot place small programs with
  few function pointers, programs whose handlers come before their table, or
  tables whose offset is not a multiple of 32. When a file holds the start of one
  revision and then another whose first words are erased, the base fits the code
  of the second.

  The search compares every possible pointer with every function start that could
  match it. `max_pointer_comparisons` bounds that work, not the short check of the
  bytes before a second table. When the search needs more than `max_pointer_comparisons`, coverage is
  `partial` and `limitations` says which value finishes the check, or to lower
  `max_scan_bytes` when that value is above the ceiling.

- **Opening the candidate**: Because the vector table does not identify a specific
  M profile (`armv6-m` vs. `armv7-m` vs. `armv8-m.main`), `open_binary_arguments`
  leaves `architecture_variant` unresolved (`architecture_variant_required: true`)
  for the caller to select. `entry_point_required` is `true` when the table is not
  128-byte aligned, which `open_binary` needs to read Reset itself. The note then
  gives the Reset address to pass as `entry_point`. When REA lists several
  vector tables, such as a bootloader and an application, `open_binary_arguments`
  is `null`: choose a row of `load_base_candidates` and use its addresses.
- **Instruction census margin**: `instruction_census` reports per-signature hit
  counts, alignment, density per KiB, `leader_profile_id`,
  `runner_up_profile_id`, and `margin_hits` across qualifying profiles. Profiles
  require at least two distinct prologue/return signature families and a
  size-scaled hit floor so single-opcode runs, random bytes, zero-filled spans,
  and `0xFF` erased flash return `status: "unknown"`. Shared RV32/RV64 RISC-V,
  MIPS32/MIPS64 MIPS, and PPC32/PPC64 PowerPC prologue/return signatures
  preserve `word_size: "unknown"` unless container headers establish 32-bit or
  64-bit width.

## Leftover ELF dynamic tables

`objcopy -O binary` from a PIE link keeps `.dynamic`, `.dynsym`, `.dynstr` and
`.rela.dyn` because they are in loadable segments. The `elf-dynamic-table`
detector looks for such a table at 4-byte file alignment in ELF32 and ELF64,
little- and big-endian, and reports it in `elf_dynamic_tables`. A table must be
terminated by `DT_NULL` within 512 entries, name `DT_SYMTAB`, `DT_STRTAB` and
`DT_STRSZ`, and declare the `DT_SYMENT` of its class.

For each table, `load_base_candidates` lists the addresses of file offset 0
under which symbol 0 is all zero, the string table starts and ends with NUL,
and every symbol names a printable string in it. The symbol count comes from
`DT_HASH` when its table is in the file. Otherwise symbols are read until the
first entry that does not decode, at most up to a following string table (the
gap may also hold sections such as `.gnu.version`). At most 65,536 entries are
read; when `DT_HASH` declares more, the rest count as `omitted` and the
`symbol-names-resolve` detail says where reading stopped. A name longer than
1,024 characters is cut and marked `name_cut`. `checks` records more support
for each base:

- `pointers-in-file`: every address-valued `DT_*` entry falls inside the file.
- `dynamic-address-referenced`: an aligned word holds the table's own address,
  as a GOT `_DYNAMIC` slot does.
- `dynamic-symbol`: a `_DYNAMIC` dynamic symbol equals the table's address.
- `relocations-not-before-start`: no relocation target is below the base.

Each candidate lists the dynamic symbols with `address`, `size`, `type`,
`binding` and `location`: `in-file` with its `file_offset`, `past-end` (such
as `.bss`), `before-start`, `undefined`, `absolute`, or `tls` for a defined
thread-local symbol, whose value is an offset in thread-local storage rather
than an address. It also lists the `rela`, `rel` and `jmprel` relocations with
their raw machine-specific `type`. `unread_tables` names each relocation table
that was not read, or read only in part, with the reason: no size entry, no
usable `DT_PLTREL`, an unexpected entry size, outside the file, or trailing
bytes that are not a whole record. A table that declares Android packed
relocations is still found, and `unread_tables` says they are not decoded. A
64-bit table with the MIPS `DT_MIPS_LOCAL_GOTNO` and `DT_MIPS_GOTSYM` entries
lists its relocation tables as unread, because MIPS n64 records pack three
types in `r_info` and the generic ELF64 split would report wrong fields. Up to 8 tables, 4 bases per table, and
1,024 symbols and relocations per base are retained, and the rest are counted.
Load bases are searched only for the 8 retained tables, and at most 64 symbol
table placements per table are attempted, including failed decodes. When further
plausible placements remain unexamined, omitted_load_base_candidates is null;
it does not claim those placements are valid candidates.

The base is the address of file offset 0, which for `objcopy -O binary` is the
lowest section address. It need not be page-aligned: a file offset is an
address minus the base. The table does not name a CPU, so `status` and
`candidates` still come from the other detectors. `open_binary` accepts a
separate `base_address` only for Cortex-M `raw-binary` images; for other
architectures, use the base to convert symbol and relocation addresses to file
offsets. A file that keeps its ELF header is read better by the ELF tools,
because its segments need not map file offset 0 at one base.

## Large results

With `detail` omitted, a result over the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
(32,768 bytes by default) returns a summary and keeps the complete Evidence. An
image with a dynamic table can name thousands of symbols and relocations, so it
often exceeds the budget. The summary keeps the detectors, the ranked
candidates, and every dynamic table with its load bases and checks. It gives
counts for uImage headers, table entries, symbols and relocations. To read those
rows, follow `delivery.next`, which pages the complete record with
`inspect_analysis_view` kind `evidence-json`. `detail: "complete"` (CLI
`--detail complete`) returns everything inline.

## Explicit unknowns and `open_binary` handoff

When no detector qualifies, `status` is `"unknown"` (never `"none"`),
`candidates` is empty, and `detectors` records the exact byte count each
detector examined.

Each candidate includes `raw_binary_support`:

- `admitted_today`: whether [`open_binary` `format=raw-binary`](../../providers/raw-binary.md)
  has a raw-binary admission path for that candidate without unresolved
  instruction-mode or load-base inputs. Caller-selected inputs remain reported
  by `open_binary_arguments` (`x86`, `x86_64`, little-endian A32 `arm` from
  ARM-state opcode censuses, Cortex-M vector-table `arm` with a derived
  `base_address` and `architecture_variant_required: true`, little-endian
  `arm64`, `6502`, and big-endian `m68k`; `EM_ARM` / `arm` `uImage` container
  headers keep `isa_mode: "unknown"` because they do not distinguish ARM-state
  from Thumb-state code, and Thumb opcode matches without a vector table leave
  the ARM profile and load addresses unresolved);
- `open_binary_arguments`: suggested arguments when admitted, without applying
  them automatically;
- `rizin_decoder_hint`: `asm_arch` and `asm_bits` for one-shot
  `execute_rizin_command` inspection when `raw-binary` does not admit the target
  and the candidate's decoder bit width is known.

## Check the scan range before relying on ELF consensus

Read `coverage.examined_bytes` and `coverage.total_bytes` alongside
`elf_census.consensus`. A unanimous result can describe only a prefix.
For example, consider a 128-byte input containing two little-endian
ELF64 headers, one for x86-64 at offset 0 and one for AArch64 at offset 64.

```sh
rea inspect-firmware-architecture-candidates mixed.bin --max-scan-bytes 64 --json
rea inspect-firmware-architecture-candidates mixed.bin --max-scan-bytes 128 --json
```

The first scan reports `candidates_found` and `unanimous` with partial
coverage. The second finds one header for each architecture. Consensus
becomes `mixed` and the overall status becomes `unknown` because no other
detector supplies a candidate. Increasing `--max-file-bytes` alone leaves
the scan range unchanged.

## Budgets and recovery

| Parameter                 |     Default | Minimum |        Ceiling | Controls                                                                                   |
| ------------------------- | ----------: | ------: | -------------: | ------------------------------------------------------------------------------------------ |
| `max_file_bytes`          |      64 MiB |    16 B |        256 MiB | Whole-file admission size (`details.limit` parameter recovery)                             |
| `max_scan_bytes`          |       4 MiB |    64 B |         64 MiB | Prefix bytes examined (`partial` coverage when smaller)                                    |
| `max_pointer_comparisons` | 268,435,456 |       1 | 68,719,476,736 | Work allowed for checking Cortex-M load addresses (`partial` coverage when more is needed) |
