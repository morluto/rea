# Bare-metal hardware footprint triage

`inspect_firmware_hardware_footprint` (`rea inspect-firmware-hardware-footprint`) scans an unknown bare-metal firmware image in one pass without requiring prior `architecture` or `base_address` guesses, reporting observed candidate load coordinates, active MMIO regions, and present hardware subsystems before callers select a deeper follow-up probe.

## Reported facts

- **Architecture & base-address candidates**: Probes ARM Cortex-M Thumb vector headers, ARM A32 exception branches, RISC-V `LUI` + machine CSR streams, Xtensa `ENTRY`/`L32R` streams, and M68000 big-endian vector headers.
- **4 KiB MMIO aperture histogram & SoC family signatures**: Aggregates observed peripheral page accesses (`0x4000_0000`, `0xE000_E000`, `0x3FF4_0000`, `0xD000_0000`, `0x0200_0000`, `0x0C00_0000`) and matches table-driven SoC family signatures (`stm32_gd32_cortex_m`, `nordic_nrf5x`, `raspberry_pi_rp2040_rp2350`, `espressif_esp32_family`, `nxp_imxrt_kinetis`, `riscv_clint_plic_platform`).
- **Subsystem bitmap & targeted next probes**: Flags which hardware subsystems (`vector_table`, `mmio_peripherals`, `system_timers_or_irqs`, `memory_protection_mpu_pmp`, `hardware_watchdog`, `fpu_coprocessor_setup`) actually appear in the image and suggests contract-validated REA tool arguments only for expressible routes.

## Session and per-call budgets

When `max_apertures` or `max_representation_bytes` is omitted, `inspect_firmware_hardware_footprint` resolves its default from `firmware.max_entries` (default `256`, range `1..4096`) and `firmware.max_representation_bytes` (default `4194304`, range `1024..16777216`). On MCP, raise either family default across subsequent operations with `update_analysis_settings`, or pass `max_apertures` / `max_representation_bytes` on an individual call.
