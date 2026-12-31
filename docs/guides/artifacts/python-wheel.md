# Python wheel inspection

`inspect_python_wheel` / `inspect-python-wheel` reads one selected local `.whl`
as a ZIP and reports its file name components, `.dist-info` metadata, entry
points, a contents inventory, and how each member compares with the wheel's
`RECORD`. It does not install the wheel, import or execute anything in it,
resolve dependencies, or contact a package index.

```bash
rea inspect-python-wheel /absolute/path/to/demo_pkg-1.2.3-py3-none-any.whl --json
```

With `--detail summary --evidence_output /absolute/path/wheel.json`, the CLI
saves the complete Evidence as a new bundle and prints a summary view with the
distribution name and version, file name tags, `WHEEL` fields, `RECORD` state
counts, top-level names, coverage, and counts of requirements, entry points,
native extensions, contents and limitations. MCP `detail: "summary"` returns
the same summary and retains the complete Evidence in the session.

For automatic delivery and recovery, see the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
Follow `delivery.next` when the result provides a retained-view call.

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_python_wheel",
  "arguments": { "path": "/artifacts/demo_pkg-1.2.3-py3-none-any.whl" }
}
```

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.

`filename` reports the components of the selected file's name:
`{distribution}-{version}(-{build})?-{python}-{abi}-{platform}.whl`, with each
compressed tag set split on `.`. It is `null`, with a limitation, when the name
does not have that shape; the archive is still inspected.

`dist_info` names the single top-level `*.dist-info` directory. When there is
none, or more than one, it is `null`, no metadata member is decoded, and the
inventory still succeeds with a limitation. A `.dist-info` directory nested
below another directory is ordinary content.

`metadata` reports `Metadata-Version`, `Name`, `Version`, `Summary`,
`Requires-Python`, `License`, `License-Expression`, and every `Requires-Dist`
and `Provides-Extra` value from `METADATA`. Field names match
without regard to case. Reading stops at the first blank line, where the
description body begins. A field the format allows once that appears more than
once is `null` and named in a limitation. Missing fields are `null`.

When REA reads `METADATA`, it lists any missing or blank
[required fields](https://packaging.python.org/en/latest/specifications/core-metadata/)
in one limitation. These are `Metadata-Version`, `Name` and `Version`.
Repeated fields get a separate diagnostic. A matching digest in `RECORD`
can still describe an incomplete metadata file.

When the wheel file name and a single `Name` field are available, REA
compares their distribution names. Case and runs of hyphens, underscores
or periods do not distinguish projects. For example, `Demo.Pkg` matches
`demo_pkg`, but `demopkg` does not. A mismatch adds a limitation and keeps
both spellings. Renaming a wheel can leave every recorded file digest
intact, so the comparison is independent of `RECORD` verification.

REA compares the file name version with a single `Version` field using
[Python version normalization](https://packaging.python.org/en/latest/specifications/version-specifiers/#normalization).
For example, `1.02` and `1.2.0` compare equal, as do `1.2rc1` and
`1.2.0-Preview_01`, or `1.2+CPU.01` and `1.2+cpu-1`. A file named for
`1.2` with metadata declaring `1.2rc1`, `1.2.post1`, `1.2.dev7`, `1!1.2`
or `1.2+cpu` gets a limitation. Both spellings remain in the report.
REA skips the comparison if it cannot parse either version.

REA applies the same name and version comparisons independently to the
single top-level `{distribution}-{version}.dist-info` directory. For
example, `demo_pkg-1.2rc1.dist-info` conflicts with `Version: 1.2` even
when the wheel file name agrees with the field and every recorded digest
matches. REA skips this check if the directory stem has empty components
or more or fewer than one hyphen. The comparison does not predict whether
a particular installer accepts the wheel.

For metadata version 2.4 and later, the [wheel format](https://packaging.python.org/en/latest/specifications/binary-distribution-format/#the-dist-info-licenses-directory)
places each `License-File` under `.dist-info/licenses/`, preserving its relative
path. REA unfolds continued lines before removing the spaces and tabs
between the colon and the path. It preserves whitespace within the path
and at its end.
REA lists missing files in one limitation, even if every file in `RECORD`
is accounted for. The check uses the ZIP inventory alone and does not
interpret license text.

Check the line before an indented continuation when a field looks short.
For example, these lines give `summary: "first\nsecond"` and `version: "1"`.

```text
Summary: first
 second
Version: 1
```

Insert a line containing `missing colon` just before the indented line.
The summary now ends at `first`. REA reports two omitted lines in
`limitations` and resumes at `Version`. Insert a blank line instead and
`version` becomes `null` because the description body has already begun.

`wheel` reports `Wheel-Version`, `Generator`, `Root-Is-Purelib` (`true` or
`false` without regard to case, otherwise `null`), `Build`, and every `Tag`
from `WHEEL`. If the decoded file has a missing or blank `Wheel-Version`,
REA returns `wheel.wheel_version: null` and names the field in `limitations`.
The compatibility tags cannot supply the wheel format version.

REA preserves the spelling on both sides and ignores case when
comparing the file name's expanded tag set with the declared `Tag` fields.
A limitation reports differences between the two sets. If REA decodes
`WHEEL` but finds no nonempty `Tag` field, it returns `wheel.tags: []` and
reports that it could not check the file name's tags.

To investigate a mismatch, compare complete triples. Each Python tag
combines with every ABI and platform tag in the file name. For example,
`demo-1.0-py2.py3-none-linux_x86_64.win_amd64.whl` expands to four triples.

```text
py2-none-linux_x86_64
py2-none-win_amd64
py3-none-linux_x86_64
py3-none-win_amd64
```

If `wheel.tags` contains only the first and last triples, every individual
label appears, but two combinations are missing. The inventory flags the
disagreement. Check which combinations the publisher intended before
using the file name to select a wheel.

When the file name and a single nonempty `Build` field both give a build
tag, REA reports a limitation if they disagree. It compares the initial
digits as a number and the suffix as case-sensitive text, following the
[wheel build tag rules](https://packaging.python.org/en/latest/specifications/binary-distribution-format/#file-name-convention).
For example, `007a` matches `7a` but differs from `7A`. The original values
remain in `filename.build` and `wheel.build`.

`entry_points` lists each `name = value` line of `entry_points.txt` with its
`[group]` in file order. If a name repeats within the same group, a limitation
counts declarations after the first for each repeated name and points to the
first repeat in `entry_points` (zero-based). Names are
[case-sensitive](https://packaging.python.org/en/latest/specifications/entry-points/#file-format).
REA separately counts distinct command names shared by `console_scripts`
and `gui_scripts` and points to the first entry that completes a pair.
Both groups use the [same scripts directory](https://packaging.python.org/en/latest/specifications/entry-points/#use-for-scripts),
so two declarations can produce just one installed command. Reusing a
command name in a plugin group does not trigger this warning.

A wheel can also ship a script file with the same name as a console or GUI
command. For example, if `demo-1.0.data/scripts/probe` and a `probe` entry
point both exist, an installer may keep only one `probe` command. REA counts
distinct exact matches directly under the corresponding
[`.data/scripts/` directory](https://packaging.python.org/en/latest/specifications/binary-distribution-format/)
and links the first pair by zero-based `entry_points` and `contents` indices.
This check does not infer platform-specific suffixes or installer behavior.

REA keeps every declared object reference without choosing a target or
importing the package.

`contents` lists file ZIP members with the stored ZIP `name`, a logical `path`
(backslashes as `/`, leading `./` removed), uncompressed and compressed sizes,
an `encrypted` flag, a `path`-derived `role` (`dist-info`, `data`,
`python-source`, `python-bytecode`, `native-extension`, or `other`), and a
`record` state. `native-extension` covers `.so`, `.pyd`, `.dylib` and `.dll`
names, including versioned shared objects such as `libdemo.so.1`. Directory
markers are omitted. `top_level` lists the distinct nonempty first path
components outside `.dist-info` and `.data`. A member whose logical path
starts with `/` stays in `contents` without contributing a top-level name.

Each member's `record` state compares it with its `RECORD` row:

| State                   | Meaning                                                                        |
| ----------------------- | ------------------------------------------------------------------------------ |
| `verified`              | The digest matches, along with any usable size declared in the row             |
| `hash-mismatch`         | The bytes were hashed and the digest differs                                   |
| `size-mismatch`         | The row's size differs from the member's size                                  |
| `no-hash`               | The row has an empty hash field, as `RECORD` has for itself                    |
| `unsupported-algorithm` | The row names an algorithm other than SHA-256, SHA-384 or SHA-512              |
| `not-listed`            | `RECORD` has no row for the member                                             |
| `record-signature`      | A `RECORD.jws` or `RECORD.p7s` member, which `RECORD` does not list by design  |
| `not-verified`          | No digest check due to missing record data, encryption, unknown size or budget |

Check the hash field before interpreting `size-mismatch` counts. REA
reports `no-hash` or `unsupported-algorithm` before comparing a row's size
with the ZIP member's size. For example, take three unencrypted three-byte
files whose `RECORD` rows each declare four bytes. With an empty hash, an
unsupported algorithm and a SHA-256 hash respectively, only the third file
gets `size-mismatch`. The inventory can report `coverage.status: "complete"`
and `coverage.verified_bytes: 0` in this case. Compare the first two rows
with `contents[].uncompressed_size` directly to find all three discrepancies.

REA looks up the stored ZIP name first and falls back to the logical path
only if no well-formed row names the stored member. For a member stored as
`./demo/a.py`, a row for `./demo/a.py` takes precedence over `demo/a.py`
even if the latter appears first. A digest mismatch on the stored name
does not trigger a second comparison against the logical path.

Rows are read as Python's `csv.reader` reads them. A quote opens a quoted
field only at the start of a field.

`record_states` counts members by state. `record` reports the `RECORD` path,
its decoded byte length, its row count, `rows_without_member` (row paths that
name no file member), and any `RECORD.jws` or `RECORD.p7s` members, which are
listed and not verified. `rows_without_member` holds at most `max_entries`
paths. `rows_without_member_omitted` counts the rest. Each row contains a
nonempty path, an empty or `algorithm=digest` hash, and a size field that can
be empty. The report counts malformed rows in a limitation and omits them.
For repeated rows with the same path spelling, the first well-formed row wins.

A `verified` member matches the digest the wheel itself declares. That does not
establish who built the wheel or that it is the file a package index published;
compare the artifact SHA-256 with the index's published digest for that.

## Limits and failures

The selected file is limited to 256 MiB by default (512 MiB maximum). Inspection
streams the file in fixed chunks for SHA-256 verification and reads the ZIP
central directory, the `.dist-info` metadata members and the hashed member data
over the same verified file handle without buffering the archive in memory. At
most 4096 ZIP entries are inventoried by default (65536 maximum). Each of
`METADATA`, `WHEEL`, `entry_points.txt` and `RECORD` is limited to 4 MiB by
default (16 MiB maximum). Exceeding one of these budgets fails without a
partial result and names the control to raise.

`max_verified_bytes` bounds the total expanded member bytes hashed against
`RECORD` (512 MiB by default, at most 4 GiB minus 1 byte). REA hashes members
as a stream. If a member exceeds the
remaining budget, REA marks it `not-verified` and continues without spending
those bytes. With three bytes left, REA can skip a nine-byte member and
still verify a later three-byte member. Coverage is `partial` and a limitation
counts the skipped members. Raise `--max-verified-bytes` to retry.

A zero budget skips digest checks. REA still compares usable `RECORD` sizes
with the ZIP sizes for unencrypted members with supported hashes, so
`size-mismatch` can appear even when `coverage.verified_bytes` is zero.

When `inspect-python-wheel --json` returns `unsupported_target`, check
`details.failure_kind`. If the file contains only `PK`, the reader recognizes
a partial ZIP signature and reports `truncated` with `details.field` set to
`header`, 2 bytes available and 4 required. A file that holds the whole
signature but ends inside the fixed ZIP record it opens is also `truncated`
at `header`. `details.required_bytes` is that record's size, for example 30
for a local file header. Retrieve the complete wheel.
A file containing only `PKX` returns `unrecognized` because the third byte
rules out the supported ZIP signatures. Check which file you selected.

Invalid ZIP input, including a member whose data fails its ZIP checksum while
being hashed, fails without a partial inventory. A missing, duplicated,
encrypted or non-UTF-8 metadata member succeeds with the inventory and an
explicit limitation. Metadata, requirements and entry points are
publisher-provided and do not establish runtime behavior or package safety.

Evidence parameters retain only caller-selected controls; execution resolves omitted budgets from the documented defaults.
