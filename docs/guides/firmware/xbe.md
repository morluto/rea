# Original Xbox executables

`inspect-artifact` and `extract-artifact` read an original Xbox executable
(XBE) offline, such as a `default.xbe`. The file name does not matter.
Recognition reads the magic `XBEH` at offset 0 and checks that the headers fit
the file and hold the section headers. If they do not, another format that
matches the file, such as an ISO 9660 image, takes precedence. Without one, the
file is still read as an XBE. A file that ends before the 0x178-byte image
header does is refused as truncated.

Nothing is executed, decrypted or patched. The header signature, section
digests and certificate keys are neither reported nor checked. Xbox 360
executables (XEX) are a different format and are not read here.

## What the root reports

Root `format_metadata` (`kind: "xbe"`) holds these fields:

- `base_address`, `headers_bytes`, `image_bytes`, `image_header_bytes`,
  `time_date`, `initialization_flags` and `tls_address`, as stored.
- `entry_point_encoded` and `kernel_thunk_encoded`, as stored. Xbox build
  tools XOR both words with a constant that differs between retail and debug
  builds.
- `entry_point_candidates`: the entry address under the published retail or
  debug constant, with one row for each section that contains it. This is an
  inference from the section ranges. An empty list means neither fits.
- `certificate`: `title_id`, `title_name`, `time_date`,
  `allowed_media_types`, `game_region` with its named `regions`,
  `game_ratings`, `disk_number` and `version`. Null when the certificate lies
  outside the headers or declares a size too small for these fields.
- `library_versions`: each library's name, version numbers, QFE number,
  approval value and debug bit.
- `debug_filename`. It is null when the header does not point to one, or, with a
  limitation, when the name cannot be read.
- `section_count`.

Section, library and debug file names show `?` for each byte outside printable
ASCII. The stored bytes are then also reported, in `name_hex` or
`debug_filename_hex`.

Addresses inside the headers map to file offsets by subtracting
`base_address`. A structure that does not lie inside the headers is not read.

`artifact_limits.xbe.header_bytes` (default 1048576) bounds the headers that are
read, and with them the section, library version and name records. A file with
larger headers is refused before they are read. The error states the size to
allow on the next call.

## Members

| Path                  | Holds                                           |
| --------------------- | ----------------------------------------------- |
| `header.bin`          | The file from offset 0 through the headers size |
| `section-<index>.bin` | One section's raw bytes; empty when it has none |

Each section member's `format_metadata` (`kind: "xbe-entry"`) records its
`name`, `virtual_address`, `virtual_size`, `raw_size` and `flags`. When
`virtual_size` exceeds `raw_size`, the loader zero-fills the rest. Members are
stored ranges and count toward `artifact_limits.expanded_bytes`.

## Limitations

Coverage is `complete` only when nothing below applies. Otherwise coverage is
`unknown` and a limitation names the cause:

- The file ends inside the headers or inside a section. The member holds only
  the bytes present.
- Bytes outside the headers and every section are not all zero, such as data
  appended after the last section. Zero bytes there count as padding.
  The check reads at most `artifact_limits.expanded_bytes`; bytes past that are
  reported as not checked.
- The certificate declares fewer bytes than its fields need. `certificate` is
  null.
- The certificate, the library versions, a section name or the debug file name
  lies outside the headers.
- A section name or the debug file name has no NUL before the headers end. The
  name is null.
- The section and debug file names overlap so much that together they exceed the
  headers. The remaining names are null.
- The title name is not well-formed UTF-16LE.
- The image header size is smaller than 0x178 bytes or larger than the headers.

Section headers that lie outside the headers are refused, because no section
could be located.

## CLI

```sh
rea inspect-artifact ./default.xbe --detail summary --evidence_output xbe-evidence.json --json
rea extract-artifact ./default.xbe --json
```

`open_binary` does not load an XBE into Ghidra or IDA. Provider loading is
discussed in [#7265](https://github.com/morluto/rea/issues/7265).

## Verification scope

Synthetic executables cover the header fields, the certificate, library
versions, retail and debug entry words, empty, cut and missing sections, cut
headers, a misplaced or undersized certificate, data outside every member,
unreadable names, a malformed title name, the header limit and the
expanded-bytes allowance. No real XBE was used.
