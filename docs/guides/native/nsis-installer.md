# NSIS installer

Use `inspect_nsis_installer` to detect an NSIS (Nullsoft Scriptable Install System)
installer appended after an explicit local PE32 or PE32+ image and read what its
first header declares. No disassembler, Windows host, or installer execution is
required.

```sh
rea inspect-nsis-installer /absolute/path/to/setup.exe --json
```

MCP accepts `{ "path": "/absolute/path/to/setup.exe" }` and an optional
`max_file_bytes`. CLI paths may be relative to the current directory; MCP paths
must be absolute.

The reader finds the PE image end the way `inspect_pe_overlay` does, then probes
each 512-byte boundary from there for the first header: a `0xDEADBEEF` signature
word followed by the `NullsoftInst` magic. A file with no overlay, no signature, or
a signature off a 512-byte boundary is refused as not an NSIS installer.

The report carries:

- `first_header_offset`, `data_length`, `data_end` and `crc_offset` (null when
  the no-CRC flag is set), plus `trailing_bytes` after the data.
- `flags` with `uninstaller`, `silent`, `no_crc` and `force_crc`, and
  `unknown_flags` for bits this reader does not name.
- `header_length`, the declared uncompressed header size.
- `header_block`: `layout` is `non_solid` with the stored `size`, whether it is
  `compressed`, and the `compression`; or `solid`, where the whole data stream is
  one compressed run and only the compression is known.

`compression` is `lzma`, `bzip2`, `deflate` or `none`. It is classified from the first
bytes of the stream. LZMA and bzip2 are matched by their leading bytes; raw
deflate has no signature and is reported when neither matches, so treat it as
the remaining possibility, not a proven match. The probes are checked against
synthetic fixtures, not real installers.

A data length that leaves the file is `truncated`; a data length too small for its
own structure or a zero header length is `malformed`.

This reader does not decompress the header block. Sections, pages, strings, the
instruction stream and embedded files are not inventoried, and the CRC is located
but not verified. Use `inspect_pe_overlay` for the layout of the bytes after the
image.
