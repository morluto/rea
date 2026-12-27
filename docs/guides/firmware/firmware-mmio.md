# Firmware MMIO access disassembly

`inspect_firmware_mmio` (`rea inspect-firmware-mmio`) finds the
candidate memory-mapped peripheral addresses in raw firmware or carved code.
It disassembles linearly from a caller-selected
`base_address`, without an external disassembler, a session or executing
target code.

Fixed-width instruction sets cannot encode a full 32-bit or 64-bit peripheral
address in one immediate. Compilers either load the address from a PC-relative
literal pool, or build it from a high and a low immediate in two instructions.
`architecture` selects the instruction set, and with it the idiom decoded.

## Supported instruction sets

Literal-pool loads place a 32-bit pointer from the image in a register. Each
resolved load is reported with `access_kind: "address_materialization"`; the
later load or store through that register is not traced.

| `architecture` | Decoded loads                                                                                            | Alignment and framing                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `arm-thumb`    | 16-bit Thumb `LDR Rt, [PC, #imm8*4]` and 32-bit Thumb-2 `LDR.W Rt, [PC, #+-imm12]` at `Align(PC + 4, 4)` | 2-byte aligned `base_address` and `scan_offset`; steps 2 bytes for 16-bit instructions and 4 bytes for Thumb-2 prefixes (`>= 0xE800`).        |
| `arm-a32`      | Conditional and unconditional 32-bit `LDR<c> Rd, [PC, #+-imm12]` at `(PC + 8) +- imm12`                  | 4-byte aligned `base_address` and `scan_offset`.                                                                                              |
| `xtensa`       | 24-bit `L32R ar, offset16` at `Align(PC + 3, 4) + (offset16 - 0x10000) * 4`                              | Mixed 16-bit narrow (`op0` in `0x8..0xD`) and 24-bit instruction framing; discovers leading/interleaved 4-byte literal pools before decoding. |

Split-immediate pairs track a high-immediate producer for
`max_window_instructions` and report the low instruction as a load, a store,
or an address materialization.

| `architecture`         | Alignment            | High-half producers          | Low-half consumers                                                                                                      | Notes                                                                                                                             |
| ---------------------- | -------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `riscv32`, `riscv64`   | 2 bytes (RV32/64IMC) | `LUI`, `AUIPC`, `C.LUI`      | `ADDI`, `C.ADDI`, `LB`/`LH`/`LW`/`LD`/`LBU`/`LHU`/`LWU`, `SB`/`SH`/`SW`/`SD`, `C.LW`/`C.SW`, plus `C.LD`/`C.SD` on RV64 | Steps mixed 16-bit RVC and 32-bit instructions; resets tracking on branches/jumps                                                 |
| `mips32le`, `mips32be` | 4 bytes              | `LUI`                        | `ORI`, `ADDIU`, `LB`/`LH`/`LW`/`LBU`/`LHU`, `SB`/`SH`/`SW`                                                              | Honours 1-instruction branch delay slots; translates `KSEG1` (`0xa0000000..0xbfffffff`) to `physical_address` (`0x0..0x1fffffff`) |
| `ppc32be`              | 4 bytes              | `LIS` (`ADDIS rD, 0, imm16`) | `ORI`, `ADDI`, `LWZ`/`LWZU`/`LBZ`/`LBZU`/`LHZ`/`LHZU`/`LHA`/`LHAU`, `STW`/`STWU`/`STB`/`STBU`/`STH`/`STHU`              | Enforces PowerPC `rA != 0` base-register rule on `ADDI` and `D`-form loads/stores                                                 |
| `arm64`                | 4 bytes              | `ADRP`                       | `ADD` (immediate / `LSL #12`), unsigned-offset `LDR`/`STR`/`LDRB`/`LDRSB`/`STRB`/`LDRH`/`LDRSH`/`STRH`/`LDRSW`          | Computes 4 KiB page-aligned `ADRP` bases from `base_address + offset`                                                             |

## CLI and MCP usage

```bash
rea inspect-firmware-mmio /path/to/stm32_app.bin \
  --architecture arm-thumb \
  --base-address 0x08000000 \
  --svd-xml "$(cat STM32F405.svd)"
```

```json
{
  "path": "/path/to/router_bootloader.bin",
  "architecture": "mips32be",
  "base_address": "0xbfc00000",
  "detail": "summary"
}
```

Each row of `accesses` carries the instruction (`instruction_offset`,
`instruction_address`, `mnemonic`, `address_register`), the accessed
`address` and MIPS `physical_address`, the attribution below, and a `source`
object with the decoder's own facts: `pool_offset`, `pool_address` and
`disassembly` for literal pools, or `pattern` and the high instruction for
split immediates. `peripheral_groups` groups MMIO accesses by CMSIS-SVD
peripheral, architectural block, or 4 KiB page. `mmio_only` (default `true`)
drops RAM, flash and unclassified addresses; `counts.candidate_accesses` still
counts every decoded access.

## Attribution

Each access and group carries `region_kind`, the region its address falls
in. Each group also carries `basis`, which says how that region was
established; an access's basis follows from its `region_kind` and whether
`peripheral_name` is set:

- `explicit_profile`: the address is inside a `<peripheral>` declared by
  caller-supplied `svd_xml`, with `derivedFrom` inheritance. A peripheral
  array (`<dim>` and `<dimIncrement>`) expands to one peripheral per instance,
  such as `UART[0]` and `UART[1]` for `UART[%s]`. `peripheral_name`,
  `peripheral_base` and `register_offset` are set; split-immediate
  architectures also bind the exact `<register>` name, including each
  instance of a register array, such as `CH0` and `CH1` for `CH%s`. A register
  inside a `<cluster>` is named by its path, such as `CH0.CTRL`. Clusters that
  use `derivedFrom` are not expanded, so their registers stay unnamed. A
  register offset declared under competing names also stays unnamed. Evidence
  records `parameters.svd_xml_sha256` instead of the XML text. Competing
  declarations that cover the same address leave the name `null` and add an
  anomaly.
- `observed_bounds`: the address points back into
  `[base_address, base_address + file_bytes)` (`region_kind: "mapped_image"`,
  clearing Thumb bit 0 for `arm-thumb`).
- `architecture_manual`: an architecturally fixed block, such as the ARMv7-M
  and ARMv8-M System Control Space (`SCB.VTOR`, `NVIC`, `SysTick`, `MPU`,
  `SAU`, `FPU`, `DWT`, `FPB`, `ITM`) for `arm-thumb`, or MIPS `KSEG1`.
- `address_map_convention`: a conventional peripheral bus or SRAM range, such
  as Cortex-M `0x40000000..0x5FFFFFFF`, Espressif `0x3FF00000..0x3FF7FFFF`
  and `0x60000000..0x600FFFFF`, or the RISC-V, PowerPC and ARM64 apertures
  listed in the implementation. `arm-a32` targets have SoC-defined memory
  maps and stay unclassified without `svd_xml`.
- `unclassified`: none of the above.

Use the instance's position in the array to check its base address.
For example, take `GPIO%s` with base `0x40010800`, three instances and
`dimIncrement` of `0x400`. With `<dimIndex>3-5</dimIndex>`, the second
instance is `GPIO4`, one increment from the base. An access at
`0x40010c0c` therefore reports `peripheral_base: "0x40010c00"` and
`register_offset: "0xc"`. Changing the labels to
`<dimIndex>A,B,C</dimIndex>` changes the name to `GPIOB` and leaves
both addresses and the offset unchanged.

## Budgets, views, and limitations

- `max_file_bytes` (default 32 MiB, maximum 64 MiB), `max_scan_bytes` (default
  and maximum 16 MiB), `max_window_instructions` (default 16, maximum 64),
  `max_representation_bytes` (default 16 MiB, maximum 64 MiB),
  `max_svd_xml_nodes` (default 200000) and `max_svd_expanded_chars` (default
  1 MiB; literal-pool architectures count only peripheral array instance
  names) report typed `details.limit`
  (`control_kind: "parameter"`) on refusal. Use `scan_offset` to page through an admitted file when it exceeds the
  per-scan limit. Each page still checks the whole-file size.
  Misaligned or out-of-range `scan_offset` values and out-of-range
  `base_address` values report field-specific `invalid_request` input errors.
  `arm-thumb` and `arm-a32` also refuse a misaligned `base_address`. The
  split-immediate architectures accept one and add an anomaly that names the
  required instruction alignment.
- `detail: "summary"` (or automatic summary when inline output exceeds the
  agent result budget) retains complete Evidence for `inspect_analysis_view`
  with `kind: "firmware-mmio"` and `collection` set to `accesses`,
  `peripheral_groups` or `anomalies`. Accesses filter by exact `region_kind`,
  `peripheral_name` or `access_kind`, and groups by `region_kind` or
  `peripheral_name`; a filter a collection cannot apply is refused.
- Linear disassembly without control-flow recovery can traverse inline data
  tables; literal-pool slots referenced by a load are not decoded as
  instructions (`decoder.suppressed_pool_slot_overlaps`). Split-immediate
  tracking clears register state at branches. Neither proves runtime MMU/MPU
  mappings, clock gating, or accesses through computed or indirect pointers.
