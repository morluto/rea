# Firmware Register Bitfield, RMW, and Status-Poll Decoding

`inspect_firmware_register_bitfields` (`rea inspect-firmware-register-bitfields`) lowers bare-metal instruction streams across five CPU instruction sets (`arm-thumb`, `arm-a32`, `riscv32`, `riscv64`, and `mips32le`) into a single hardware Micro-IR to decode MMIO direct writes, read-modify-write (`ORR`/`BIC`/`ANDI`) bitmasks, and hardware status-polling spin loops — while projecting only the CMSIS-SVD registers and bitfields actually touched by the binary.

## When to Use It

- **Zero-waste CMSIS-SVD bitfield attribution**: Full vendor `.svd` files contain 1,000+ peripherals and tens of thousands of bitfields (often 2–15 MiB of XML). Passing `svd_xml` slices and retains **only** the registers and `<field>`/`<enumeratedValue>` definitions touched in the scanned window (`touched_svd_registers`).
- **Read-Modify-Write (RMW) recovery**: Resolves load-modify-store idioms (`LDR` -> `ORR`/`BIC` -> `STR` on ARM, `LW` -> `ORI`/`ANDI` -> `SW` on RISC-V and MIPS32) into exact `set_mask`, `cleared_mask`, and named bitfield actions (`set_bits`, `clear_bits`, `write_value`).
- **Hardware bug and hang auditing**: Flags `unbounded_mmio_poll_loop` (tight status-bit spin loops without an observed loop counter decrement), `write_to_read_only_bitfield`, `reserved_bits_modified`, and `ambiguous_svd_register_address`.

## CLI Usage

Vendor `.svd` files frequently span multiple megabytes, which exceeds OS command-line argument limits (`ARG_MAX` on Linux and the 32 KiB command-line limit on Windows). On the CLI, `--svd-xml` accepts a JSON string file path, `-` (standard input), or a small inline JSON string:

```bash
# Stream a multi-megabyte vendor SVD via stdin without command-line expansion:
jq -Rs . ./STM32F103.svd | rea inspect-firmware-register-bitfields ./firmware.bin \
  --architecture arm-thumb \
  --base-address 0x08000000 \
  --svd-xml -
```

Or save the JSON-encoded SVD once and pass its file path alongside summary delivery and Evidence retention:

```bash
jq -Rs . ./STM32F103.svd > ./STM32F103.svd.json
rea inspect-firmware-register-bitfields ./firmware.bin \
  --architecture arm-thumb \
  --base-address 0x08000000 \
  --svd-xml ./STM32F103.svd.json \
  --detail summary \
  --evidence_output ./bitfields-bundle.json
```

## Paging Retained Views

When the decoded operation stream exceeds the inline agent result budget, page `operations`, `touched_svd_registers`, or `anomalies` through `inspect_analysis_view` with `view: { kind: "firmware-register-bitfields", collection: "operations", offset: 0, limit: 64 }`.
