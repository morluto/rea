# Game Boy Advance ROMs

`inspect-artifact` and `extract-artifact` read a Game Boy Advance cartridge
ROM (`.gba`) offline. The file name does not matter. A complete 192-byte
header is recognized by an ARM `B` at `0x00`, the fixed value `0x96` at
`0xB2`, and either the boot logo at `0x04..0xA0` or a matching complement
check. REA compares the logo by SHA-256 digest and does not carry the logo
bytes. For a short header, a matching logo or the combination of the ARM
branch and fixed value is enough to report truncation at the file's end
offset.

For a complete header, a matching complement check alone cannot make up
for a missing branch or a wrong fixed byte. If both the logo and the
complement check fail, the GBA reader also declines the image. When no
other reader recognizes it, `inspect-artifact --json` returns
`target_unavailable` before inventory.

A branch can still point before the ROM. For example, entry word
`0xEAFFFFFD` targets offset -4. With the fixed byte and a valid complement
check, inspection returns an inventory with `entry.target_offset: null`
and `unknown` coverage. Nothing is executed, decompressed or patched.

## What the root reports

Root `format_metadata` (`kind: "gba-rom"`) holds:

- `rom_bytes`: the file length.
- `entry`: the stored word at `0x00` and `target_offset`, the file offset its
  ARM `B` reaches. The offset is null if the word is not a branch or if the
  branch targets a location before the ROM. A cartridge maps file offset 0
  at `0x08000000`.
- `nintendo_logo`: `match` or `mismatch`.
- `title_raw_hex` and `title` (12 bytes at `0xA0`), `game_code` (4 bytes at
  `0xAC`) and `maker_code` (2 bytes at `0xB0`). `title` stops before the first
  NUL byte; its other non-printable bytes show as `?`. Non-printable bytes in
  `game_code` and `maker_code` show as `?`.
- `fixed_value` (`0x96` in a valid header), `unit_code`, `device_type` and
  `software_version`.
- `complement_check`: the declared byte at `0xBD` and the value computed over
  `0xA0..0xBC`, with `status` `match` or `mismatch`.
- `multiboot_layout` and `multiboot`. A multiboot image is sent over the link
  cable into 256 KiB of work RAM at `0x02000000` and repeats this header with
  extra fields at `0xC0..0xE4`. The layout is `possible` when the file fits
  in 256 KiB and the ARM `B` at `0xC0` has a nonnegative target offset.
  A branch before offset zero leaves `multiboot_layout` at `not-applicable`.
  When the layout is possible, `multiboot` holds `ram_entry`, `boot_mode`,
  `slave_id` and `joybus_entry`. A field the file
  ends before is null, not zero. Nothing in the
  header states how an image is booted, so `possible` is not a claim that it
  is a multiboot image.

Check each `target_offset` against `rom_bytes` before trying to read the
target instruction. REA calculates the branch destination even when the
file ends before it. For example, a 196-byte file can contain the branch
at `0xC0` and report `multiboot_layout: "possible"` with a `ram_entry`
target of `0xE0`. The instruction at that destination is outside the file.

## Members

| Path          | Holds                               |
| ------------- | ----------------------------------- |
| `header.bin`  | The 192-byte header at `0x00..0xC0` |
| `program.bin` | The whole file, as stored           |

Each member's `format_metadata` (`kind: "gba-rom-entry"`) records `role`
(`header` or `program`). Both are stored ranges and are counted separately
toward `artifact_limits.expanded_bytes`.

## Limitations

Coverage is `complete` only when nothing below applies. Otherwise coverage is
`unknown` and a limitation names the cause:

- The entry branch points before the start of the ROM.
- Fewer than four bytes remain at the cartridge entry branch target. The
  decoded target offset and stored ROM bytes are retained. The same check
  applies to the RAM and Joybus entry targets in a complete multiboot header.
- The logo differs from the boot logo the BIOS compares.
- The declared complement check differs from the computed one.
- Reserved bytes at `0xB5..0xBC` or `0xBE..0xC0` are not zero.
- The multiboot layout could apply but the file ends before `0xE4`,
  including inside the RAM entry branch word at `0xC0..0xC3`; the
  limitation names that offset.
- The file is longer than the 32 MiB cartridge window; the limitation names
  the offset where the extra bytes begin.

There is no fixed size ceiling. Only the header is parsed. Inventory still
reads the stored members, including `program.bin`, to hash them.

## CLI

```sh
rea inspect-artifact ./game.gba --detail summary --evidence_output gba-evidence.json --json
rea extract-artifact ./game.gba --json
```

## Recover a short cartridge header

If `inspect-artifact` returns `unsupported_target`, check
`details.failure_kind` and `details.format` before changing tools. For
`truncated` and `gba-rom`, the reader recognized the cartridge but could
not finish the header. For example, a capture ending just after the fixed
byte at `0xB2` reports `offset: 179`, `available_bytes: 179` and
`required_bytes: 192`. The last value is the full header length. The
remaining 13 bytes would complete only the header.

Reacquire the full ROM and retry the same command. Padding the capture
would invent fields such as the complement byte at `0xBD`.

## Opening the program image

For a cartridge image, `program.bin` starts with the ARM branch at file
offset zero. With [raw-binary](../../providers/raw-binary.md) and generic
`arm`, `--entry-point` also sets the load address of that first byte.
With Ghidra configured, inspect the complete extracted image at the
cartridge base.

```sh
rea inspect-native-load-image ./program.bin --target-format raw-binary \
  --architecture arm --entry-point 0x08000000 --provider ghidra --json
```

For example, `entry.target_offset: 192` places the branch destination at
`0x080000C0`. Passing that address as `--entry-point` would shift the
entire image forward by 192 bytes.

The generic ARM selection uses Ghidra's `ARM:LE:32:v7` language. Check
instruction support against the ARM7TDMI. A separate `--base-address`
requires an ARM M-profile variant, which does not describe this CPU.
Caller-selected Ghidra languages are discussed in
[#5657](https://github.com/morluto/rea/issues/5657).

## Verification scope

Synthetic images cover header facts, a logo, complement and fixed-value
mismatch, recognition by logo or by complement check, the multiboot fields,
a file above 256 KiB, a backward and a non-branch entry word, and a truncated
header. The fixtures carry a test logo pattern that tests register, not the
boot logo. No commercial ROM was used.
