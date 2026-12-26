# PE overlay

Use `inspect_pe_overlay` to report bytes appended after an explicit local PE32 or
PE32+ image. No disassembler, Windows host, or target execution is required.

```sh
rea inspect-pe-overlay /absolute/path/to/application.exe --json
```

MCP accepts `{ "path": "/absolute/path/to/application.exe" }`. CLI paths may be
relative to the current directory; MCP paths must be absolute. See the shared
[caller-selected paths](../../reference/mcp-contracts.md#caller-selected-paths) contract for the recorded selection.

The image end is the maximum of `SizeOfHeaders` and each contributing section's
declared `PointerToRawData + SizeOfRawData`. Check `sections[].extends_image`
before excluding a declared range from the overlay.

For example, take a 1,024-byte PE with 512 bytes of headers and one section
declaring 512 raw bytes at offset 512. With characteristics `0x80`
(uninitialized data only), `image_end` stays at 512 and the last 512 bytes
form an overlay. Adding the initialized-data bit (`0xc0` combined) moves
`image_end` to 1,024 and makes `present` false even if the section name and
raw bytes stay the same.

Each section also records the loader's mapping
offset: `PointerToRawData` rounded down to a multiple of 512 bytes unless the
image declares matching nonzero `SectionAlignment` and `FileAlignment` below
512 bytes, which retain their raw offsets. Rounding does not shorten the image
end. Zero-size sections and sections whose only content flag is
`IMAGE_SCN_CNT_UNINITIALIZED_DATA` are listed and do not move the image end. A
nonempty section that also sets `IMAGE_SCN_CNT_CODE` or
`IMAGE_SCN_CNT_INITIALIZED_DATA` keeps its raw bytes in the image.
`present` is false when the file ends at that image end. The report lists at
most 96 sections, the Windows loader limit the PE format documents. When
`NumberOfSections` declares more, `section_coverage.status` is `partial`, a
limitation names the declared count, and every declared section still counts
toward the image end. `header_anomalies` carries the declared header values
the shared PE reader accepted but the loader ignores or caps, such as a
`SizeOfHeaders` that ends before the section table, so the reported
`size_of_headers` keeps its warning.

When `section_coverage.status` is `partial`, use `image_end` directly.
Computing it from the returned `sections` alone can produce a false
overlay. For example, consider a 5,120-byte file with 4,608 bytes of
headers and 97 sections. The first 96 declare zero raw bytes.
Compare two results from `rea inspect-pe-overlay app.exe --json`
when only the last section's raw size changes.

| Raw bytes in section 97 at offset 4,608 | `image_end` | `present` | Overlay size |
| --------------------------------------- | ----------- | --------- | ------------ |
| 0                                       | 4608        | `true`    | 512 bytes    |
| 512 bytes of code                       | 5120        | `false`   | 0 bytes      |

Both reports have `section_coverage.declared: 97` and
`section_coverage.reported: 96`. The section that changes the result
is outside the returned list.

The overlay is the half-open span from the image end to the file size.
`security_directory` records the declared `IMAGE_DIRECTORY_ENTRY_SECURITY`
offset and size with its outcome: `absent`, `table`, or `malformed` with the
defect. When a `table` lies entirely inside the overlay span, the report
splits it into a `certificate_table` range and the surrounding `other` ranges,
in file order. A table that sits wholly inside the mapped image stays out of
the split. A table that starts inside the image and ends in the overlay keeps
the overlay span: its bytes stay in one `other` range and a limitation names the
overlap. The shared directory checks require an eight-byte-aligned offset
outside the headers, a size that can hold a certificate entry header and is a
multiple of eight bytes, and a range inside the file. If a check fails, a
limitation names the defect and the bytes stay in ordinary `other` ranges.
Each `other` range includes its offset, size, SHA-256, a Shannon entropy
sample of at most the first 4096 bytes, and the first 16 bytes as hex.
`leading_format` uses the shared probes for bounded prefixes and trailers,
including binary and XML plist signatures. Formats that need more context,
including nested native executables and ESP flash layouts, and markers without
a probe, such as 7z, CAB, NSIS, and Inno, stay `unrecognized`.

A `certificate_table` range can account for the entire overlay even when
the first certificate entry is malformed. For example, suppose the image
ends at offset 1024 and the security directory points to the final 16 zero
bytes starting there. The overlay report shows `present: true`,
`security_directory.status: "table"` and one `certificate_table` range.
Check the entry framing with `inspect_pe_certificates` on the same file.

```sh
rea inspect-pe-certificates /absolute/path/to/application.exe --json
```

In this example the first `WIN_CERTIFICATE` declares a zero `dwLength`,
shorter than its eight-byte header. The command reports
`details.format: "pe-certificate-table"` and `details.failure_kind: "malformed"`.
The overlay reader checked the location and size of the directory only.

This inspection does not identify packers and does not treat an overlay as a
packed payload. It does not verify Authenticode signatures, certificate chains,
or digest coverage. Bytes inside the mapped image, including section slack
between virtual size and raw size, are not reported as overlay; appended data
can hide there.

The default read budget is 64 MiB (`max_file_bytes`, ceiling 512 MiB); a larger
file fails. The entropy window is fixed. Raw ranges are bounds-checked only for
sections that move the image end. When such a section's
`PointerToRawData + SizeOfRawData` leaves the file, or `SizeOfHeaders` exceeds
the file size, the inspection fails without a partial report. The refusal carries
`details.failure_kind: "truncated"`, `details.format: "pe"`, and byte extent
fields. A section failure gives the declared `PointerToRawData` value as its
numeric `offset` and `section[<index>].PointerToRawData` as its `field`.
`available_bytes` counts bytes from that offset to the file end, or zero when
the offset is beyond the file. `required_bytes` is `SizeOfRawData`. A
`SizeOfHeaders` failure reports `offset: 0`, `field: "SizeOfHeaders"`, `available_bytes` equal
to the file size and `required_bytes` equal to `SizeOfHeaders`. Zero-size and
uninitialized-only sections are listed as declared without that check, so a
successful report does not mean every declared raw range lies inside the file.

Layout reference: [Microsoft PE format](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format).
