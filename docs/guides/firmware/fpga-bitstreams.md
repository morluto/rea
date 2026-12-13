# FPGA bitstreams

`inspect-artifact`, `extract-artifact`, and `compare-artifacts` recognize
Xilinx 7-Series (`.bit` TLV containers, raw `.bin`, and bit-swapped SPI/BPI
`.bin`) and Lattice iCE40 (`.bin` IceStorm configuration streams) offline
without vendor tools or per-chip tile databases.

REA decodes configuration packet streams, device identity, read-only security
and MultiBoot registers, fabric frame sets, and initialized BRAM regions
(de-swizzled into extractable `.bin` images suitable for soft-core CPU
architecture detection, MMIO analysis, and native disassembly). REA never
flashes devices, executes code, decrypts encrypted bitstreams, or reconstructs
gate-level LUT/PIP routing netlists.

```sh
rea inspect-artifact ./artix7_soc.bit --json
rea extract-artifact ./artix7_soc.bit --json
rea compare-artifacts ./v1.bit ./v2.bit --json
```

## Recognized formats and root metadata

Root `format_metadata` has kind `fpga-bitstream` (or compact
`fpga-bitstream-summary` in summary views):

| Field                      | Meaning                                                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `vendor`, `variant`        | `"xilinx"` (`xilinx-7series-bit`, `xilinx-7series-bin`) or `"lattice"` (`lattice-ice40-bin`)                                             |
| `family`, `device_name`    | Resolved device family (`artix-7`, `kintex-7`, `virtex-7`, `spartan-7`, `zynq-7000`, `ice40`) and part name                              |
| `idcode`, `bit_order`      | Xilinx JTAG `IDCODE` (null for iCE40) and `"normal"` or `"bit-swapped"` byte bit order                                                   |
| `header`, `comments`       | Xilinx `.bit` `a`/`b`/`c`/`d`/`e` TLV header fields, or Lattice iCE40 `0xFF 0x00 ... 0x00 0xFF` comment lines                            |
| `packet_summary`           | Total, Type 1, Type 2, and NOP packet counts plus bounded normalized register writes                                                     |
| `frames`                   | Frame counts by block type (`CLB_IO_CLK`, `BLOCK_RAM`, `CFG_CLB`), duplicate `FAR` overwrites, and BRAM count                            |
| `security`                 | Read-only `CTL0` flags (`DEC`, `EFUSE_KEY`, `SBITS`, `PERSIST`, `CONFIGFALLBACK`), public `CBC` IV, UG470 CRC-32C / iCE40 CRC-16 verdict |
| `boot`                     | Xilinx `WBSTAR` MultiBoot targets + `IPROG`, or Lattice `icemulti` boot-vector slots, `warmboot`, `nosleep`, and `freqrange`             |
| `terminated`, `trailing_*` | Whether `DESYNC` / `Wakeup` closed the stream, plus trailing byte count and whether trailing bytes are padding                           |

## Entries, BRAM extraction, and semantic diffing

Each bitstream projects onto orthogonal virtual entries so both soft-core
extraction and `compare_artifacts` work directly:

| Path                                                                                                   | Contents                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/registers.json`                                                                                | Canonical register, security, and boot snapshot (excludes container `variant`, `.bit` timestamps, NOPs, and CRCs)                                                 |
| `frames/clb_logic.bin`, `frames/cfg_clb.bin`, `frames/other_frames.bin`, `frames/bram_unaddressed.bin` | Canonical Xilinx tagged frame records (`uint32be far_or_anchor_tag` with bit 31 set when hardware FAR is unknown + `uint32be seq_index` + 404-byte frame payload) |
| `frames/cram_bank_*.bin`                                                                               | Lattice iCE40 CRAM bank bit matrices                                                                                                                              |
| `frames/bram_partial_*.bin` / `frames/bram_bank_*_partial.bin`                                         | Observed raw frames/rows for incomplete BRAM columns or banks (full `bram/*.bin` extraction omitted, `coverage: "unknown"`)                                       |
| `bram/bt1_<half>_r<RR>_c<CCC>_t<TT>_y<0\|1>.bin`                                                       | De-swizzled 2 KiB Xilinx 7-Series `RAMB18` data (`INIT_00..3F`, parity stripped) for complete 128-minor columns                                                   |
| `bram/bank<B>_ebr<SS>.bin`                                                                             | De-interleaved 512-byte Lattice iCE40 EBR block (little-endian 16-bit word order) for complete 256-row slots                                                      |
| `multiboot/slot_<N>_0x<ADDR>.bin`                                                                      | Secondary in-file Lattice iCE40 `icemulti` MultiBoot sub-bitstream image                                                                                          |
| `encrypted/payload.bin`                                                                                | Opaque ciphertext entry (`encrypted: true`) when `CTL0.DEC = 1`; extraction is refused                                                                            |
| `trailing/payload.bin`                                                                                 | Non-padding bytes trailing after `DESYNC` / `Wakeup` or past a `.bit` `'e'` payload                                                                               |

Entry `format_metadata` has kind `fpga-bitstream-entry`. `compare_artifacts`
compares `role`, `has_parity_bits`, `parity_sha256` (the SHA-256 of stripped
`INITP_00..07` parity bytes), and `overwrite_count` alongside member bytes.
Because `config/registers.json` omits `.bit` build timestamps, NOPs, and CRC
words, comparing two bitstream revisions cleanly separates hardware fabric
edits (`frames/*`), soft-core BRAM firmware patches (`bram/*`), and boot or
security register changes (`config/registers.json`).

## Soft-core CPU hand-off and limitations

- For plaintext bitstreams containing initialized BRAM regions, `inspect_artifact`
  suggests `extract_artifact` followed by `inspect_firmware_architecture_candidates`
  on the extracted `bram/*.bin` files, then `inspect_firmware_mmio` or
  `open_binary` (`raw-binary`) for soft-core disassembly.
- Xilinx 7-Series `RAMB36` mode interleaves even/odd bits across `y0` and `y1`;
  because `RAMB36_IN_USE` lives in device-specific Block Type 0 control frames,
  inventory emits the observed 2 KiB `RAMB18` halves without guessing primitive
  mode.
- Encrypted Xilinx bitstreams (`CTL0.DEC = 1`) never emit decoded fabric or
  BRAM entries, preserve public `CBC` IV bytes in metadata, mark
  `encrypted/payload.bin` with `encrypted: true` and `hash_status: "unavailable"`,
  and refuse extraction.
- Unlisted or absent Xilinx `IDCODE` values remain `family: "unknown"` with
  `coverage.status: "unknown"` and skip 7-Series 101-word frame and `RAMB18`
  BRAM decoding rather than guessing chip geometry.
- Whole-file buffered decoding is capped at 64 MiB and all parsed register
  histories, comments, frame buffers, BRAM images, and `config/registers.json`
  share one `artifact_limits.expanded_bytes` budget enforced before allocation.

## Verification scope

Unit, reader, and boundary tests cover Xilinx `.bit` / raw `.bin` / bit-swapped
`.bin` and Lattice iCE40 `.bin` recognition and parsing, closed-form 7-Series
`RAMB18` data and parity de-swizzling across tiles below and above HCLK, iCE40
CRC-16-CCITT and EBR unpacking, duplicate `FAR` overwrite and trailing payload
detection, encrypted payload refusal, semantic `compare_artifacts` diffs across
BRAM / CLB / config / parity planes, and end-to-end BRAM extraction into
`inspect_firmware_architecture_candidates` and `inspect_firmware_mmio` using
synthetic RV32I bitstreams.
