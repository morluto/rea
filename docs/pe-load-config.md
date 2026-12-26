# PE TLS callbacks and load configuration

Use `inspect_pe_load_config` to locate declared TLS callbacks and inspect the load
configuration of an explicit local PE32 or PE32+ image. No disassembler, Windows
host, or target execution is required.

```sh
rea inspect-pe-load-config /absolute/path/to/application.exe --json
rea inspect-pe-load-config /absolute/path/to/application.exe --max-callbacks 256 --json
```

MCP accepts `{ "path": "/absolute/path/to/application.exe" }`. CLI paths may be
relative to the current directory; MCP paths must be absolute. See the shared
[caller-selected paths](reference/mcp-contracts.md#caller-selected-paths) contract for the recorded selection.

The complete Evidence includes the artifact path, SHA-256, directory file ranges,
and callback-array file ranges. `tls` reports the raw data range, index address,
zero-fill size, characteristics and any callbacks before the terminator. Callback VAs
are hexadecimal strings to preserve 64-bit precision. RVA, mapped file offset,
and section are derived locations; unknown mappings are `null`.
TLS template file offsets require file-backed bytes within the declared image;
file-alignment padding outside a section's virtual extent leaves the offset
unknown while retaining the stored address range.

When `examined_callbacks` is zero, check `tls` to distinguish three cases.

- With no TLS directory, `tls` is `null`.
- A TLS directory with `address_of_callbacks: "0x0"` has empty `callbacks`
  and `callback_array_locations` arrays.
- A nonzero address can point to an array whose first slot is null.
  `callbacks` is still empty, but `callback_array_locations` records the
  terminator's file range, four bytes for PE32 or eight bytes for PE32+.

`load_config` reports fields only when its declared `Size` covers the entire
field. MSVC x86 images often declare a 64-byte load-config data directory while
the structure's own `Size` is larger. REA reads 4 bytes for `Size`, checks
that its declared extent is contiguously file-backed, then rereads up to 512
bytes from the structure's start to decode fields. The highest supported
field ends at byte 176 for PE32 and byte 288 for PE32+. The report includes
both `directory.size` and `size`. `structure_location` gives the entire range
covered by `Size`. Evidence locations include that range beside the declared
directory range when they differ. Unavailable fields are `null`. A covered
zero pointer remains `"0x0"`.
The report includes the security cookie, PE32 SafeSEH table/count, CFG pointers
and table/count, address-taken IAT and long-jump tables/counts, EH continuation
table/count, and XFG check pointer. CHPE and dynamic relocation pointers are raw
values. The dynamic relocation table offset (DWORD) and section (WORD) are
reported separately when `Size` covers them, including zero values; REA does
not infer a VA from that pair or decode the target and mitigation-table entries.

For example, run `rea inspect-pe-load-config app.exe --json` on a
PE32+ image with a 64-byte directory declaration and a file-backed
load configuration. The eight-byte security cookie pointer begins
at byte 88 of the structure. If those bytes are all zero, changing
the structure's own `Size` by one byte can change the result.

| `load_config.directory.size` | `load_config.size` | `load_config.security_cookie` |
| ---------------------------- | ------------------ | ----------------------------- |
| 64                           | 95                 | `null`                        |
| 64                           | 96                 | Object with `va: "0x0"`       |

Check whether the pointer object exists before reading its
`file_offset`. The first result leaves the pointer unknown. The
second records a zero address with a null file offset.

Guard flags retain the raw DWORD, recognized names, unknown bits, and the CFG
entry stride. Mitigation claims derived from those flags carry
`evidence_kind: "inferred"`; they do not prove runtime enforcement. The image is
never executed. Missing directories are observed absence of those declarations,
not proof that no callback or mitigation exists by another mechanism.

The default [read allowance](reference/limits-and-recovery.md#static-reader-read-allowance) is 64 MiB of reads (`max_file_bytes`, ceiling 512 MiB),
whatever the file size. The default
callback budget is 64 (`max_callbacks`, ceiling 4096). An exact-budget array is
accepted if its next slot is null.

Count the nonzero slots when choosing `--max-callbacks`. Repeated
addresses each consume one slot. The null terminator appears in
`tls.callback_array_locations` but does not consume a callback.

For example, run `rea inspect-pe-load-config sample.exe --max-callbacks 2 --json`
on a PE32+ image whose array contains the same address twice followed by
a null slot. The report has `examined_callbacks: 2` and the three slots
occupy 24 bytes. A third copy of the address before the terminator causes
a `resource_constraint` refusal. The same refusal occurs with four copies.
The `effective_value` of 2 in `details.limit` tells you where the walk
stopped. Raising the limit to 3 admits the three-copy case only.

A TLS directory `Size` below its structure is
read at its RVA, cited as `tls.structure_location`, and reported in
`header_anomalies`, and a zero directory RVA is
absent, as the loader treats them; see
[PE header admission](guides/native/binary-diagnostics.md#pe-header-admission).
Truncated, ambiguous or unmapped directory and
callback-array storage fails closed, as does budget exhaustion; no partial
success is returned. An unmapped callback **target** retains its VA/RVA with an
unknown file offset. Load-config versions beyond the supported fields remain
undecoded.

Layout references: [Microsoft PE format](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format),
[IMAGE_LOAD_CONFIG_DIRECTORY32](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-image_load_config_directory32),
and [IMAGE_LOAD_CONFIG_DIRECTORY64](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-image_load_config_directory64).

For a real cross-compiled fixture, run `npm run verify:pe:load-config` with Zig
on PATH (or `REA_ZIG` set to its path). The script builds PE32 and PE32+ samples
and inspects them through the public CLI without running them.
