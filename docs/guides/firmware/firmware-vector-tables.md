# Firmware interrupt and trap vector tables

`inspect_firmware_vector_table` (`rea inspect-firmware-vector-table`) decodes
ARM M-profile exception/IRQ vector tables (`armv6-m`, `armv7-m`, `armv7e-m`,
`armv8-m.base`, `armv8-m.main`, `armv8.1-m.main`, the same variant names
`open_binary` accepts for raw images), classic ARM A/R-profile instruction
exception tables (`arm-a-r`), RISC-V `mtvec` trap tables (`riscv`), Atmel AVR
flash interrupt jump tables (`avr`), and Motorola 68000 big-endian exception
vector tables (`m68k`) directly from a local firmware image without opening an
analysis session or executing target code.

## When to use it

Bare-metal and RTOS microcontroller firmware enters execution through hardware
reset, fault, timer, and peripheral interrupt vectors rather than a hosted
`main` symbol. Use `inspect_firmware_vector_table` to:

- Inventory `InitialSP`, `Reset`, `NMI`, `HardFault`, `MemManage` / `BusFault` /
  `UsageFault` / `DebugMonitor` (ARMv7-M and ARMv8-M Mainline; reserved on
  ARMv6-M and ARMv8-M Baseline), `SecureFault` (ARMv8-M Mainline, present only
  with the Security Extension), `SVCall`, `PendSV`, `SysTick`, and external
  `IRQ 0..N` handler entry points before disassembling individual ISRs with
  `open_binary` or Rizin.
- Detect Thumb bit-0 clear violations (`invalid_even_thumb_address`), non-zero
  reserved slots (`nonzero_reserved`), an initial stack pointer that is not
  word-aligned, VTOR alignment below the 128-byte ARMv7-M/ARMv8-M minimum, and
  handlers shared by several slots (`shared_handler_groups`, most-shared first),
  which is how a default handler usually appears. `vtor_aligned` is `null` on
  ARMv6-M, whose VTOR is optional and implementation-defined.
- Decode RISC-V `mtvec` `JAL`, compressed `C.J`, and `AUIPC`+`JALR` jump slots
  (clearing `JALR` bit 0 and reporting slot 0's target in `trap_entry_address`
  while leaving `reset_code_address` `null`) across standard cause codes
  (`MachineSoftwareInterrupt`, `MachineTimerInterrupt`,
  `MachineExternalInterrupt`) and local interrupt slots (`>= 16`).
- Disassemble classic ARM A/R-profile (`arm-a-r`) 8-slot A32 exception tables
  (`Reset`, `UndefinedInstruction`, `SupervisorCall`, `PrefetchAbort`,
  `DataAbort`, `Reserved`, `IRQ`, `FIQ`) encoded as `B <target>`,
  `LDR pc, [pc, #±imm12]` (resolving 4-byte-aligned 32-bit literal-pool handler
  pointers and keeping odd or unaligned PC loads unknown when ARMv4/v4T and
  ARMv5T–v7 interworking rules differ or violate A32 alignment), `MOV pc, #imm`,
  or `SUBS pc, lr, #imm` / `MOVS pc, lr`, checking 32-byte `VBAR` alignment and
  flagging infinite self-branches (`b .`).
- Decode Atmel AVR (`avr`) flash interrupt vectors with 2-byte or 4-byte slots.
  A padded `RJMP` can look like two short slots with an empty interrupt.
  When the width is ambiguous, REA reports only RESET. Use the device layout
  to set both `avr_slot_bytes` (CLI `--avr-slot-bytes`) and `max_entries`
  (including RESET). This also
  keeps trailing startup code out of the interrupt table.
  Use the byte address of file offset zero for `base_address`. REA also reports
  `slot_address`, `reset_code_address` and `target_code_address` in bytes.
  For example, if a listing gives a target as program word `0x10`, look
  for byte address `0x20` in REA. The conversion is the same for both slot
  widths. If the listing already uses byte addresses, compare them directly.
- Decode Motorola 68000 (`m68k`) 32-bit big-endian exception vector tables
  (`InitialSSP`, `Reset`, `BusError`, `AddressError`, `IllegalInstruction`,
  `ZeroDivide`, `CHK`, `TRAPV`, `PrivilegeViolation`, `Trace`, Line 1010/1111
  emulators, `Level1Autovector`..`Level7Autovector`, `TRAP0`..`TRAP15`, and user
  device vectors `64..255`), flagging odd stack or handler addresses.
- Bind external IRQ numbers to declared peripheral interrupt names from an
  optional caller-supplied CMSIS-SVD XML text (`svd_xml`) within
  `max_svd_xml_nodes` and `max_svd_expanded_chars` without guessing vendor names
  when no profile is provided.

## CLI and MCP usage

```bash
rea inspect-firmware-vector-table firmware.bin \
  --architecture armv7-m \
  --base-address 0x08000000 \
  --vector-table-offset 0 \
  --max-entries 128

# Emit a bounded summary receipt while saving complete Evidence to a bundle
rea inspect-firmware-vector-table firmware.bin \
  --architecture armv7-m \
  --base-address 0x08000000 \
  --detail summary \
  --evidence_output vector-table.evidence.json
```

In MCP, call `inspect_firmware_vector_table` with `path`, `architecture`, and
`base_address`, plus optional `vector_table_offset`, `avr_slot_bytes`,
`max_entries`, `svd_xml`, `max_svd_xml_nodes`, `max_svd_expanded_chars`,
`max_file_bytes`, and `detail` (`"complete"` or `"summary"`).

`inspect_firmware_vector_table` is an agent-budget operation. With `detail`
omitted, the CLI and an MCP session that retains Evidence and offers
`inspect_analysis_view` return complete Evidence inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
(32,768 bytes by default). A larger CLI result prints delivery facts and
includes a summary only when the summary fits. Follow `delivery.next` to page a
saved result with `inspect-analysis-view`; if the CLI saved no copy, use
`delivery.rerun.complete` for inline output or `delivery.rerun.retained` to save
a new bundle. `--detail complete` returns the full Evidence inline, and
`--detail summary --evidence_output /absolute/path/vector-table.evidence.json`
saves a bundle before printing the summary.

On MCP, an over-budget result returns the retained summary when it fits and can
be retained; if the summary is withheld, use
`details.reported_limits.agent_budget.next` from the `resource_constraint`
error. Other sessions return complete Evidence within the transport limit.
Explicit `detail: "complete"` returns all decoded slots inline;
`detail: "summary"` retains the complete Evidence and returns its summary. Page
retained Evidence with `inspect_analysis_view` (`kind:
"firmware-vector-table"`, collections `arm_entries`, `arm_ar_slots`,
`riscv_slots`, `avr_slots`, `m68k_entries`, `shared_handler_groups`, and
`anomalies`, or `kind: "evidence-json"`).

## Locate an ARM vector table after a header

Set `base_address` to the address of file byte zero. REA adds
`vector_table_offset` in bytes to obtain `vector_table_address`. For example,
if the image starts at `0x08000000` and the first 512 bytes are a header,
the table starts at `0x08000200`.

```bash
rea inspect-firmware-vector-table firmware.bin --architecture armv7-m \
  --base-address 0x08000000 --vector-table-offset 512 \
  --max-entries 16 --detail complete --json
```

Check both the file offset and the mapped address. The Reset slot at file
offset 516 has `slot_address` equal to `0x8000204`. Passing the table address
as the base counts the header twice and shifts that slot to `0x8000404`.
Both choices yield `vtor_aligned: true` and read the same Reset word, so
alignment and a plausible reset handler alone cannot confirm the mapping.

### Include external IRQs in the slot count

The ARM M-profile example above stops at SysTick. The first 16 slots
include InitialSP and the core exception slots. To examine external IRQ
`n`, include at least `17 + n` entries and check that the corresponding
four bytes are present. For IRQ 0, repeat the command with
`--max-entries 17`. Look for `slot_index: 16` and `irq_number: 0` in
`arm_entries`. With the 512-byte prefix, this word starts at file offset 576.

The bound also affects `shared_handler_groups`. If slots 2, 3 and 16
all contain `0x08000291`, the group for `0x8000290` lists only slots
2 and 3 at the original limit. Raising it to 17 includes slot 16 and
changes `slot_count` from 2 to 3.

## Provenance and limitations

- Architectural slot names (`Reset`, `HardFault`, `SysTick`,
  `MachineTimerInterrupt`) carry `name_basis: "architecture_manual"`.
- External IRQs matched through `svd_xml` carry `name_basis: "explicit_profile"`
  and `peripheral_name`. If several peripherals give the same IRQ number the
  same name, the slot keeps that name and reports `peripheral_name: null`.
  If the names differ, the slot reports `name: null` and lists the candidates
  in `ambiguous_profile_names`.
- Unmapped external IRQs keep `name: null` (`name_basis: "observed_slot"`).
- On RISC-V, whether the CPU uses `mtvec` in `DIRECT` or `VECTORED` mode at
  runtime is determined by `csrw mtvec` code rather than the table bytes alone.
  In vectored mode slot 0 also receives every synchronous exception. A CLIC
  table (`mtvt`) holds handler addresses rather than jumps, so its slots decode
  as `unrecognized`.
- CMSIS-SVD `<interrupt>` values are bound as ARM IRQ numbers, M68000
  user-device `irq_number` values (value `n` names slot `64 + n`, through slot
  255), or RISC-V `mcause` codes 16 and up. A declaration without a name or with a value that
  is not a non-negative integer is reported in `anomalies` rather than dropped.
- Slots that would lie past the end of the 32-bit address space are not
  decoded, and coverage is `partial`.

## Sources

Exception numbers follow the Armv6-M, Armv7-M and Armv8-M Architecture
Reference Manuals and CMSIS-Core `IRQn_Type` (`core_cm0plus.h`, `core_cm3.h`,
`core_cm23.h`, `core_cm33.h`). VTOR alignment follows the manuals' TBLOFF
field; CMSIS places it at bit 7 on Cortex-M3/M4/M7/M23/M33 and at bit 8 on
Cortex-M0+, so ARMv6-M alignment is reported as unknown. RISC-V causes, `mtvec`
modes and alignment follow the RISC-V Privileged Architecture; CLIC follows the
RISC-V CLIC specification. The `<interrupt><value>` type is `xs:integer` in
`CMSIS-SVD.xsd`; hexadecimal values are also accepted because vendor files use
them.
