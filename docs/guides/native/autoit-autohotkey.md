# AutoIt and AutoHotkey executables

`inspect_autoit_autohotkey` / `inspect-autoit-autohotkey` reports whether one
local PE executable was compiled from an AutoHotkey script (Ahk2Exe) or an
AutoIt script (Aut2Exe), or whether a file is a compiled AutoIt `.a3x` script.
For AutoHotkey it returns the complete script text. It does not execute the
file and does not need either compiler.

```bash
rea inspect-autoit-autohotkey /absolute/path/to/tool.exe --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path:

```json
{
  "name": "inspect_autoit_autohotkey",
  "arguments": { "path": "/artifacts/tool.exe" }
}
```

## AutoHotkey scripts

Ahk2Exe stores the script as plain text in an `RT_RCDATA` resource. It names
the resource `>AUTOHOTKEY SCRIPT<` when it compiles from a `.bin` base, and
uses resource ID 1 when it compiles from an `.exe` base, as the Ahk2Exe
shipped with AutoHotkey 1.1.37 does. Ahk2Exe writes `; <COMPILER: vX>` as the first line.
Because many programs use ID 1, an ID 1 resource is read as a script only
when it starts with that line; a named resource is read either way.

Each script in `autohotkey_scripts` has:

- `resource`: `{ "kind": "name", "name": ">AUTOHOTKEY SCRIPT<" }` or
  `{ "kind": "id", "id": 1 }`;
- `offset`, `bytes`, and `sha256` of the resource data in the file;
- `compiler_version` from the first line, or null without it;
- `utf8_bom`, and `encoding`: `utf-8` when the data decodes as UTF-8,
  `not-utf-8` otherwise;
- `text`: the complete script without its byte order mark, or null when the
  data is not UTF-8 or the text is omitted. It is the script as Ahk2Exe stored
  it, with `#Include` files merged in.
- `text_omitted`: null, or `exceeds-evidence-size` when the script is UTF-8
  but its text, escaped as JSON together with the earlier scripts' text, would
  not fit in one Evidence record. Control characters such as NUL take six
  characters each when escaped. The `offset`, `bytes` and `sha256` still
  identify the script, so it can be extracted from the file.

## AutoIt containers

Aut2Exe stores the compiled script in an AU3 container: 16 fixed bytes,
`AU3!`, and a 4-byte subtype such as `EA05` (older compilers, which append
the container to the executable) or `EA06` (current compilers, which store it
as a resource). The reader looks for a container in three places only:

| `location`      | Where                                                      | `bytes`                               |
| --------------- | ---------------------------------------------------------- | ------------------------------------- |
| `rcdata-script` | the `RT_RCDATA` resource named `SCRIPT` (EA06 compilers)   | the resource size                     |
| `overlay`       | the first byte after the PE image (EA05 compilers)         | from the container to the end of file |
| `file-start`    | offset 0 of a file that is not a PE image (an `.a3x` file) | the whole file                        |

Each container reports `offset`, `bytes`, `subtype` (ASCII when printable,
otherwise hex) and `subtype_hex`. The script inside is encrypted and
compressed by the compiler. REA does not decrypt or decompile it, so AutoIt
source is not returned.

The AutoIt interpreter `AutoIt3.exe` and the compiler's own stubs carry the 16
fixed bytes without `AU3!`, so they are not reported as compiled scripts.

## Verdict

The `verdict` follows from the payloads alone:

- `identified` with `compiler` `autohotkey` when only AutoHotkey scripts were
  found, or `autoit` when only AutoIt containers were found;
- `unknown` with `unknown_reason` `conflicting_markers` when both were found,
  `packed` when neither was found and the image has UPX (`UPX0`, `UPX1`,
  `UPX2`) or MPRESS (`.MPRESS1`, `.MPRESS2`) sections listed in
  `packer_sections`, or `no_markers` otherwise.

Ahk2Exe and Aut2Exe can compress the whole executable with UPX or MPRESS,
which also compresses the resources. Unpack such a file with the packer's own
tool before inspecting it. A missing payload does not establish that the
executable was not built from a script by another tool.

## Delivery and limits

Without `detail`, the result is the complete Evidence when it fits the agent
result budget. A larger result, usually a long script, is retained and
replaced by a summary with the verdict, containers, packer sections and each
script's resource, range, digest, compiler version, encoding and line count,
without its text. Each of those lists is `items` and `omitted`: the leading
rows that fit a fixed share of the summary, and how many more the complete
record holds. `inspect_analysis_view` with kind `evidence-json` pages the
complete record. Pass `detail: "complete"` to return it directly.

`max_file_bytes` (default 64 MiB) bounds the bytes read: the headers, the
resource directory, the overlay start and the script resources. The file may
be larger. `max_entries` (default 16384) bounds the resource directory
entries examined for each lookup; a tree that cannot be read completely fails
rather than being reported as `no_markers`. A tree that needs more than 65,536
entries reports `fixed_ceiling`, because no accepted `max_entries` admits it.
