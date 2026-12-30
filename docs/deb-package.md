# Debian package inspection

`inspect_deb_package` / `inspect-deb-package` reads one selected local `.deb`
without installing it, running maintainer scripts, or contacting a mirror. It
reports the SysV ar container, parsed control identity and relationships, which
maintainer scripts are present, and a bounded data.tar file inventory.

```bash
rea inspect-deb-package /absolute/path/to/hello_2.03-1_all.deb --json
```

The CLI resolves relative paths against the caller's working directory; MCP requires
an absolute filesystem path. See the shared [caller-selected paths](reference/mcp-contracts.md#caller-selected-paths) contract for
the recorded selection:

```json
{
  "name": "inspect_deb_package",
  "arguments": { "path": "/artifacts/hello_2.03-1_all.deb" }
}
```

## Observations

`ar` records the global `!<arch>\n` magic, each member's stored name, role,
size and file offset, and the `debian-binary` format version. Extra members
that are neither `debian-binary`, `control.tar*`, nor `data.tar*` stay in
`extra_member_names`; they are not guessed as control or data. Only the first
`debian-binary`, `control.tar*`, and `data.tar*` member is read; a later member
with the same role is also listed in `extra_member_names`, is not decoded, and
keeps coverage partial.

Sparse files in either inner tar return `unsupported`. This includes GNU
sparse entries and pax records with `SCHILY.realsize` or `SUN.holesdata`.
The stored payload alone cannot establish the file's logical contents.

If `coverage.status` is `partial` while `issues` and
`ar.extra_member_names` are both empty, check `limitations` for bytes
after the end marker inside `control.tar` or `data.tar`. For example,
append a 512-byte block of zeros to a complete `data.tar` before
packaging it. Changing two bytes in that block to nonzero values leaves
the entry list and `coverage.examined_data_bytes` unchanged but makes
coverage partial. The limitation names the affected tar and counts the
two nonzero bytes, even though the entire block was examined.

A separate limitation counts nonzero bytes left after a compressed stream. For
gzip, these are the bytes after the last gzip member. For Zstandard, they
are the bytes after the last complete frame, including any one to three bytes
that start another frame marker. A full marker followed by a cut frame is a
truncated stream. REA inventories the archive and reports `partial` coverage
when nonzero bytes follow a stream. `dpkg-deb` can still list and extract a
package with a few such bytes after gzip. Zero bytes in that place do not
affect coverage.

REA reads only the first paragraph of the `control` file. The resulting
`control` holds Package, Version (epoch, upstream, revision), Architecture,
Maintainer, Installed-Size, Section, Priority, Homepage, the Description
synopsis, Source, Multi-Arch, and Essential. Relationship fields
Depends, Pre-Depends, Recommends, Suggests, Conflicts, Breaks, Replaces,
Provides, and Enhances are parsed into groups of alternatives with version
operators and architecture qualifiers. The obsolete operators `<` and `>` are
reported as `<=` and `>=`, which is how `dpkg` reads them, and
`obsolete_operator` holds the operator the package declares. Missing optional
fields stay `null`, not empty lists or empty strings.

Relationship versions and `Version` use the same checks for epochs, empty
version parts, and internal whitespace. For example, `Depends: libold (>= 1:) | libnew (>= 1:2.0-3)`
retains `libnew` and reports an unreadable alternative for `libold` because
its upstream version is empty. Coverage is `partial`.

REA checks `Package`, `Version`, and `Architecture` in the first paragraph.
Each missing or empty identity field produces a `malformed` issue and makes
coverage `partial`. Values in later paragraphs cannot fill these gaps.

A repeated field in the first paragraph makes coverage `partial`.
For example, `Depends: libc6` followed by `depends: zlib1g` leaves
`control.relationships.depends` as `null`. Neither line takes precedence.
One malformed issue counts the repeated field names, ignoring case.
Other fields and the file inventory remain available.

If an expected dependency is missing, check for a blank line before
`Depends`. For example, placing `Depends: libc6` directly after
`Architecture: all` in the first paragraph lists `libc6` under
`control.relationships.depends`. Insert an empty line between those fields
and the same key becomes `null`. Both inspections can report `complete`
coverage with no issues.

`conffiles` and `md5sums` report presence and counts of lines that contain a
non-whitespace character; blank and whitespace-only lines are not counted.
Maintainer scripts (`preinst`, `postinst`, `prerm`, `postrm`, `config`) report
only the interpreter line and byte length. Script text is not returned and is
never executed. The `triggers` file is a dpkg directive list, not a maintainer
script, so it is not counted here.

`data_entries` inventories data.tar paths with type, mode, size, owner, and
symlink or hardlink target. PAX `uid` and `gid` records override the numeric
owner IDs in the tar header. An empty value restores the header ID. A
nonempty value outside the decimal range 0 through 9007199254740991 or
with nondecimal characters gives `null` for that ID.

`md5sums_cross_check` compares listed md5sums paths to regular files and
hard links in that inventory. It skips symbolic links and does not hash
file contents.

For example, suppose `md5sums` lists `usr/bin/tool` and `usr/bin/alias`.
The data archive contains the regular file `tool` and an alias pointing
to it. Both paths appear in `data_entries` and coverage can be `complete`
in either case.

| Alias type | `listed` | `present` | `missing_from_inventory` |
| ---------- | -------- | --------- | ------------------------ |
| `hardlink` | 2        | 2         | 0                        |
| `symlink`  | 2        | 1         | 1                        |

If the cross-check reports a missing path that you can see in the
inventory, check the entry's `type` before looking for missing data.

When `md5sums_cross_check` is `null`, check `control.md5sums` before
interpreting the result. A missing file has `present: false` and
`count: null`. A file with invalid UTF-8 has `present: true` and
`count: null`, with `partial` coverage and a `malformed` issue for `md5sums`.

An empty, readable `md5sums` has `count: 0` and still produces a cross-check.
For example, with two regular files in the data inventory, `listed` is 0
and `missing_from_md5sums` is 2 even when coverage is `complete`.

Debian packaging tools leave conffiles out of `md5sums`, because the
administrator may edit them. `conffiles_missing_from_md5sums` says how many of
`missing_from_md5sums` the package declares in `conffiles`. When the two counts
are equal, no other file is missing from `md5sums`. The field is absent when
`conffiles` is not valid UTF-8, and in Evidence saved before the field existed.

gzip, Zstandard, xz, and uncompressed control/data members are decoded
in-process. xz uses `@napi-rs/lzma` under the same `max_control_bytes` and
`max_data_bytes` budgets as gzip and zstd. bzip2 and lzma members are
unsupported. Package signatures (debsig/dpkg-sig) are not verified.

`inspect_deb_package` is an agent-budget operation. With `detail` omitted,
the CLI and an MCP session that retains Evidence and offers
`inspect_analysis_view` return complete Evidence inline when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget),
which defaults to 32,768 compact JSON bytes. Larger results include
`delivery` facts and return a `summary` of identity, ar members,
coverage and counts when it also fits. When the summary is withheld, the CLI
prints the delivery facts and MCP returns `resource_constraint` with its
paging call at `details.reported_limits.agent_budget.next`. Follow
`delivery.next` when present to page the complete Evidence through
`inspect_analysis_view` kind `evidence-json` without reopening the `.deb`.
The response's `delivery.note` states the recovery, and a cache-file
`delivery.next` names the retained file's path and Evidence ID. If the CLI
reports `delivery.retained: "not-retained"`, use `delivery.rerun.complete`
for full output or `delivery.rerun.retained` to save a new bundle.
`--detail complete` / `detail: "complete"` requests the full Evidence inline
even when it exceeds the agent result budget; the MCP transport limit still
applies. Other MCP sessions deliver complete Evidence within that limit.

The CLI accepts `--detail summary --evidence_output /absolute/path/deb.json`
to save the complete Evidence in a bundle of your choosing and print the
summary. An MCP server without Evidence retention refuses explicit summary
and returns complete Evidence when `detail` is omitted.

## Failed inspection

A file that is not a Debian ar archive or a tar header whose checksum fails
reports `unsupported_target` with a `failure_kind` of `malformed` or
`truncated`. A member extending past EOF normally reports `truncated`,
but a BSD inline name can hit its size limit first. Members and control facts
already parsed stay on the refusal as partial diagnostics. A per-file pax
header, GNU long name or long link with no following member also reports
`malformed` and retains the preceding entries, and so does a second one of the
same type before the member they describe.

For an early `truncated` failure, check `details.reason` to see whether the
reader reached the first member. A file containing only `!<arch>` lacks
the eighth byte, LF. The refusal keeps the file hash in
`details.partial_observation` but has no partial ar inventory. A shorter
prefix or a CR in place of LF yields `malformed`.

If the file contains `!<arch>\n` followed by only the text `debian-binary`,
the first member header is truncated. In that case
`details.diagnostics.partial.ar` records the complete magic and an empty
`members` list. Recover the complete package before interpreting that list.

For example, append a fourth ar member header after `debian-binary`,
`control.tar.gz` and `data.tar.gz`. Set the member size equal to the BSD
inline name length and keep just one byte after the header.

- With `#1/4096`, `inspect-deb-package --json` reports `unsupported_target`
  with `details.failure_kind: "truncated"`.
- With `#1/4097`, REA reports `resource_constraint` before checking the extent.
  Check `details.reported_limits.boundary` for `ar_member_name_bytes`.
  Increasing `--max-ar-members` cannot raise the fixed name limit.

Both refusals retain the first three names in
`details.diagnostics.partial.ar.members`.

A bzip2 or lzma control or data member is `unsupported_target`. An xz member
whose native decoder cannot load on this platform is the same refusal. Truncated
or corrupt xz reports `unsupported_target`. Earlier ar members and a successfully
parsed control archive remain available on that refusal.

Caller-selected budgets (`max_file_bytes`, `max_ar_members`,
`max_control_entries`, `max_data_entries`, `max_control_bytes`,
`max_data_bytes`) fail as `resource_constraint` when exceeded and name the
option that may move. When the measured package size fits the 512 MiB
file ceiling, `details.limit.required_value` gives the byte count needed for
`max_file_bytes`. Larger files report `fixed_ceiling` without a parameter
retry. This check takes place before the ar archive is parsed.

For `max_data_bytes`, budget for the entire decompressed tar stream,
including headers and padding. Neither the compressed ar member size nor
the sum of extracted file sizes gives this number. For example, a
101-byte `data.tar.gz` can expand to a 10,240-byte tar containing one
2,048-byte file. In this example `--max-data-bytes 10239` still fails.
This command allows the full stream for that package.

```sh
rea inspect-deb-package ./demo.deb --max-data-bytes 10240 --json
```

Fixed reader allowances (4096 bytes for one resolved ar member name, 8 PAX
or GNU extension headers, global PAX headers included, before one tar entry, 65,536 relationship
alternatives across the control file) also fail as `resource_constraint`, not
as invalid input, with the partial report attached. No request option raises
them.

## Relationship to other tools

- `inspect_artifact` recognizes a `.deb` and recommends
  `inspect_deb_package` for the control metadata and `data.tar` inventory.
- Desktop capture of an installed package through `dpkg-deb` is a different
  authority: this reader never launches `dpkg` and never installs the archive.
