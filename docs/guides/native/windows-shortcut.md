# Windows Shell Link shortcuts

`inspect_windows_shortcut` / `inspect-windows-shortcut` answers whether one
selected local file is a Windows Shell Link (`.lnk`), which target path,
arguments, working directory, and icon location it records, which volume and
network names `LinkInfo` stores, and which ExtraData blocks follow the
strings. It reads the file without resolving or executing the target and does
not require a Windows SDK, COM, or a network.

```bash
rea inspect-windows-shortcut /absolute/path/to/shortcut.lnk --json
```

The CLI resolves relative paths against the caller's working directory. MCP
and the advertised input schema require an absolute filesystem path and
preserve that exact selection:

```json
{
  "name": "inspect_windows_shortcut",
  "arguments": { "path": "/artifacts/shortcut.lnk" }
}
```

## Check whether the recorded arguments are readable

If you started with `inspect-artifact`, a `windows-shortcut` inventory with
`coverage.scope: "root"` and `coverage.status: "complete"` covers the file
bytes. Run `inspect-windows-shortcut` on the same file to check the fields
declared by the header.

For example, a 76-byte shortcut with only `HasArguments` and `IsUnicode`
set can have complete root inventory coverage. The shortcut reader reports
partial coverage with `coverage.failing_offset: 76` because the argument
character count is missing. Treat the arguments as unknown and recover the
complete file before concluding that the shortcut passed no arguments.

### Distinguish an absent argument field from empty text

With complete coverage, check `normalized_result.string_data.arguments`
alongside the derived `arguments_present` observation. Two shortcuts can
both report `false` and an argument length of zero.

- With `HasArguments` clear, `arguments` is `null`.
- With `HasArguments` set and a stored count of zero, `arguments.value`
  is `""`. The two-byte count still occupies space in the file, so
  `location.bytes` is 2 and `byte_length` is 0.

A single space makes the `arguments_present` observation true. The observation alone
cannot tell you how many arguments a program would parse. For a Unicode
shortcut, `argument_length` counts UTF-16 code units. A single character
such as U+1F680 occupies two units and four bytes, plus the two-byte count.

## Compare shortcut timestamps

For `header.creation_time`, `access_time` and `write_time`, check `raw`
before sorting by `iso8601`. A raw value of `"0"` means no timestamp and
gives `iso8601: null`. A value of `"1"` already gives a date in 1601.

Each tick is 100 nanoseconds. The UTC rendering shows the millisecond
containing the tick, so distinct times can look identical.

| `raw`                  | `iso8601`                  |
| ---------------------- | -------------------------- |
| `"116444735999999999"` | `1969-12-31T23:59:59.999Z` |
| `"116444736000000000"` | `1970-01-01T00:00:00.000Z` |
| `"116444736000000001"` | `1970-01-01T00:00:00.000Z` |

To order these observations, compare the decimal strings as exact
integers. Converting them to JavaScript `Number` loses the one-tick
differences.

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte
length. `header` is the 76-byte `ShellLinkHeader`: `LinkFlags` and
`FileAttributes` as raw values plus documented names, creation/access/write
FILETIMEs as decimal strings with a UTC rendering when available, file size, icon index, `ShowCommand` (`normal`, `maximized`, or
`minimized`), and hotkey modifiers. Undocumented `ShowCommand` values are
decoded as `normal`, as specified.

`id_list` is present when `HasLinkTargetIDList` is set. Each item keeps its
file offset, size, and type byte. Root-folder, volume, and file-entry items
are decoded when those layouts match documented shell-item headers, including
the 8.3 short name on a file entry. Every other item is `raw` with a SHA-256
of its payload. An invalid item extent, missing TerminalID, or bytes after the
TerminalID make coverage partial. Earlier items remain available, and parsing
resumes at the declared end of the list when that extent fits the file.

`link_info` reports volume drive type, serial, label, local base path, and
common network relative link names, with Unicode variants when the header
declares them. ANSI strings use a byte-preserving Latin1 projection; the
original system ANSI code page is unobserved.
LinkInfo header sizes `0x1D` through `0x23` make coverage partial. The report
retains the stored header size, readable ANSI fields, and following sections.

`string_data` reports name, relative path, working directory, command-line
arguments, and icon location according to `LinkFlags`, each with encoding,
`CountCharacters`, byte length, and the decoded value. `IsUnicode` selects
UTF-16LE, with a Latin1 projection for ANSI. A stored count above 260 makes
coverage partial for name, relative path, working directory, or icon location.
The report retains readable values and following fields. Command-line arguments
are exempt from that format limit and count toward the retained string budget.
[MS-SHLLINK StringData](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-shllink/17b69472-0f34-4bcf-b290-eccdb8de224b)

For Unicode StringData, count UTF-16 code units when checking the
260-unit limit. For example, U+1F30E takes two code units. Inspecting
a shortcut with that character at the end of its name gives these
results when the remaining fields are valid:

| Name before U+1F30E | `count_characters` | `byte_length` | `location.bytes` | Coverage   |
| ------------------- | ------------------ | ------------- | ---------------- | ---------- |
| 258 ASCII letters   | 260                | 520           | 522              | `complete` |
| 259 ASCII letters   | 261                | 522           | 524              | `partial`  |

The second name has only 260 Unicode code points. The count on disk
still exceeds the limit. Use `location.bytes` to advance past the
field, since it includes the two-byte count that `byte_length` excludes.

`extra_data.blocks` lists each parsed block's signature, size and offset.
The four-byte terminal record has its own `extra_data.terminal_offset`.
A size value below 4 ends the list. For example, after a 76-byte header
with no optional fields, `03 00 00 00` gives an empty block list and a
terminal offset of 76. Two bytes appended after that record leave the
terminal offset unchanged but make coverage partial at offset 80.

With `04 00 00 00` instead, the declared block is too short for its
eight-byte header. The terminal offset is null and
`coverage.failing_offset` is 76.

`EnvironmentVariableDataBlock` and `IconEnvironmentDataBlock` expose ANSI and
Unicode targets. `TrackerDataBlock` exposes the NetBIOS machine id and droid /
birth-droid GUIDs. Version-1 UUID MAC and timestamp values are labelled
`evidence_kind: "derived"`. `mac` is null when the UUID's node has the multicast
bit set: that marks a random node, not a network card address. The GUID still
shows the node bytes. `KnownFolderDataBlock` and `SpecialFolderDataBlock`
keep their folder identifiers. `ConsoleFEDataBlock` keeps the code page.
`PropertyStoreDataBlock` and unrecognized signatures stay raw with SHA-256.
Decoded fixed-size blocks with a mismatched length retain raw payload hashes
and make coverage partial. Later blocks remain readable when the declared
block extent fits the file.
When `HasExpString`, `HasDarwinID`, `HasExpIcon`, or `RunWithShimLayer`
declares a block, the terminal record lets REA report a missing block and mark
coverage partial. If parsing stops before the terminal, an unseen block remains
unknown.

The report retains stored `LinkInfo` fields and environment target strings.
Derived target observations skip paths from `LinkInfo` when `ForceNoLinkInfo`
is set, and skip paths from `EnvironmentVariableDataBlock` when
`DisableLinkPathTracking` is set.
Unreadable ignored paths do not obscure other recorded targets when parsing
continues. If parsing stops early, existing path uncertainty remains.

`observations` are derived only from those documented fields: whether
arguments are present, argument character length, target extension, whether
`ShowCommand` is minimized, and whether the icon location differs from the
recorded target path. That comparison is `null` unless the icon and a recorded
target are both full paths: a stored filename, relative path, or `%VAR%` form
cannot show that two locations differ. Windows stores the `LinkInfo` path only
as ANSI when the system code page can represent it. An ANSI path with non-ASCII
bytes is therefore not compared with a Unicode icon location, or the reverse,
because the code page is unobserved. This workflow does not emit verdicts
about intent.

Two ANSI paths can also remain incomparable. Multibyte trail bytes can look
like ASCII letters or backslashes, so the Latin1 projection cannot safely
undergo Unicode case folding or path normalization. Exact stored byte spellings
can establish equality; a byte-identical prefix followed by ASCII filename
tails can still establish equality or difference. Other opaque ANSI comparisons
remain unknown. LinkInfo joins involving non-ASCII ANSI parts retain an unknown
full-path identity; a known suffix extension can still be reported. Non-ASCII
ANSI extension text stays unknown rather than becoming a guessed Unicode
extension. Raw fields and artifact identity are preserved. The code page in a
ConsoleFE block describes the console and does not establish the original
system ANSI encoding for these paths.

The target extension stays unknown when a LinkInfo or environment target is
unreadable, or when parsing stops before a declared environment block is found.
An independently established full-path match still gives
`false` for `icon_location_differs_from_target`. Without such a match, the
comparison remains unknown.

A missing optional section is observed absence of that structure. It is not
proof the shortcut never carried that data in another container.

## Limits and failures

The selected file is limited to 1 MiB by default (16 MiB maximum). At most 256
IDList items (4096 maximum) and 64 ExtraData blocks (1024 maximum) are
examined by default. Retained string payload bytes across StringData,
LinkInfo, and ExtraData are limited to 64 KiB by default (1 MiB maximum).
These limits are the per-call inputs `max_file_bytes`, `max_id_list_items`,
`max_extra_data_blocks`, and `max_string_bytes`, with CLI flags
`--max-file-bytes`, `--max-id-list-items`, `--max-extra-data-blocks`, and
`--max-string-bytes`. An exhausted budget reports `details.limit` naming the
exhausted control; raise that input on the next call. Malformed `HeaderSize`
or `LinkCLSID`, and exhausted budgets, fail without partial success. A file shorter than the 76-byte header whose first 20 bytes
still carry a valid `HeaderSize` and `LinkCLSID`, or that ends inside those 20
bytes while matching them, is reported as `truncated` with
`details.available_bytes` and `details.required_bytes`; a shorter file with a
wrong `HeaderSize` or `LinkCLSID` stays `malformed`. Truncation after a
valid header, ExtraData size overruns, and odd Unicode lengths return partial
coverage with `coverage.failing_offset`.
A LinkInfo, VolumeID, or network-name string offset that points inside its
structure header or outside its structure is reported at the offset field.
A `LinkInfoHeaderSize` below 0x1C does not shrink the mandatory 28-byte
header, so an offset in that header is still reported at the offset field
and the path stays unreadable.
Coverage is never `complete` when issues are present.
A PropertyStoreDataBlock shorter than 12 bytes or a ShimDataBlock shorter than
136 bytes makes coverage partial. The report retains the block's signature,
size, and payload digest and continues to following blocks.

The selected path must be a regular file. Symbolic links are rejected.
UNC paths and other host-prefixed device paths, such as `\\server\share\a.lnk`
and `\\?\UNC\server\share\a.lnk`, are rejected before any filesystem call. On
Windows, a path whose parent directory is a symbolic link or junction is
rejected before anything follows that link. The check covers the directories
Windows opens after removing `.` and `..`, so `C:\alias\..\real\a.lnk` is
checked at `C:\real` only; a `\\?\` path is checked as written. A mapped
network drive cannot be told apart from a local drive by its path and is not
rejected.
This workflow does not resolve, open, or execute the link target or call COM,
and it does not contact a network for a path on a local volume.
