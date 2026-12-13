# Intel SPI Flash Descriptor (IFD) images

REA inspects, extracts, and semantically diffs offline Intel SPI NOR flash images
that start with an Intel Flash Descriptor (`0x0FF0A55A` at offset `0x10` after
16 `0xFF` bytes on ICH8+/PCH, or at offset `0x00` on ICH7) through the existing
`inspect_artifact`, `extract_artifact`, and `compare_artifacts` operations under
format `intel-ifd`.

## Supported versions and regions

- **IFD v1** (ICH7–9-Series PCH): 8-slot `FRBA` with 12-bit 4 KiB page base/limit
  fields, 3-bit `FLCOMP` flash densities, and 8-bit `FLMSTR` read/write masks plus
  16-bit Requester IDs.
- **IFD v2** (100-Series+/C620/Xeon/Atom): up to 16-slot `FRBA` with 15-bit 4 KiB
  page base/limit fields (supporting 32 MiB+ SPI images), 4-bit `FLCOMP` flash
  densities, and 12-bit plus extended 4-bit `FLMSTR` read/write masks covering
  regions `0..15` (`Descriptor`, `BIOS`, `Intel ME`, `GbE`, `Platform Data`,
  `Device Exp1/2`, `Secondary BIOS`, `EC`, `IE`, `10GbE_0/1`, `PTT`).
- **ME VSCC table (`FLUMAP1` at `0xEFC`)**: extracts bounded JEDEC flash vendor
  and device IDs (`vscc_entries`).

## Security and payload probes

- **Master Access Matrix (`FLMSTR1..FLMSTR6`):** decodes Host CPU/BIOS, Intel ME,
  GbE, Device Expansion, EC, and IE per-region read/write permissions and derives
  `security.descriptor_locked`, `security.me_region_host_readable`,
  `security.me_region_host_writable`, and `security.me_can_write_bios`.
- **Bounded BIOS and ME probes:** reads up to 1 MiB of an active `regions/01_bios.bin`
  region to classify `bios_region_payload_hint` (`uefi`, `coreboot-cbfs`,
  `empty-erased`, or `unknown`) — delegating UEFI volume-header admission to the
  shared `admitUefiFlashImage` check (up to `UEFI_FIRMWARE_LIMITS.inputBytes`,
  128 MiB) when `_FVH` appears in that leading window — and probes the start of
  `regions/02_me.bin` for Intel ME/CSME `$FPT` partition table magic
  (`me_fpt_signature_present`).
- **UEFI hand-off:** when `regions/01_bios.bin` carries an aligned UEFI Firmware
  Volume (`_FVH`), `inspect_artifact` emits `next_probes` routing to
  `extract_artifact` and `inspect_uefi_firmware` even when a multi-megabyte Intel
  ME region pushes the BIOS volume past `inspect_uefi_firmware`'s 1 MiB leading
  probe window.

## CLI workflow

```sh
rea inspect-artifact ./spi_flash_dump.bin --json
rea extract-artifact ./spi_flash_dump.bin --output-root "$PWD/extracted" --json
rea inspect-uefi-firmware ./extracted/regions/01_bios.bin --json
rea compare-artifacts ./before_spi.bin ./after_spi.bin --json
```

## Comparison and partial dumps

- `compare_artifacts` compares `intel-ifd-entry` metadata (`region_index`,
  `region_type`, `base_address`, `limit_address`, `host_readable`,
  `host_writable`, `me_readable`, `me_writable`, `payload_hint`) in addition to
  each region's SHA-256 content digest, surfacing descriptor unlocks and region
  boundary shifts independently of unchanged regions.
- Standalone 4 KiB `descriptor.bin` dumps or truncated flash captures preserve
  parsed descriptor metadata and present regions while omitting out-of-range
  regions with explicit limitations and `unknown` coverage.

## Limitations

- Read-only and offline: REA does not flash hardware, modify descriptors, decrypt
  Intel ME/CSME partitions, decompress UEFI or Coreboot payloads inside the IFD
  reader, or execute firmware code.
