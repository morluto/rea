# capa capability matches

`inspect_capa_matches` / `inspect-capa-matches` runs the `capa` command
installed on the host against one selected local file and reports the
capabilities capa matched: each rule's name and namespace, the ATT&CK
techniques and Malware Behavior Catalog behaviors the rule declares, and the
addresses that satisfied it. The result is bound to the SHA-256 of the analyzed
file and to the capa version capa reports. The file is read, never executed.
REA installs nothing and downloads nothing.

```bash
rea inspect-capa-matches /absolute/path/to/sample.exe --json
rea inspect-capa-matches /absolute/path/to/sample.bin \
  --rules_path /absolute/path/to/capa-rules --capa-format sc64 --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires absolute paths and preserves the exact selection. The MCP `format`
input is `--capa-format` on the CLI, because `--format` selects the CLI's
output format. There is no
artifact-id input: to analyze a file pulled out of an archive or bundle, pass
the path of the extracted file.

```json
{
  "name": "inspect_capa_matches",
  "arguments": { "path": "/artifacts/sample.exe" }
}
```

## Setup

Install capa 7 or later. The standalone release binaries include capa's rules;
a `pip install flare-capa` install does not, so pass `rules_path` to a checkout
of the capa rules in that case. Put `capa` on `PATH` or set `REA_CAPA_COMMAND`
to the executable. REA runs that command and does not verify its
implementation; the Evidence records the version capa printed in its result
document.

When the command cannot be found or started, the call fails with
`capability_unavailable` and the remediation names `REA_CAPA_COMMAND`. Other
tools are unaffected.

## How the analysis runs

REA streams the selected file into an owned private temporary snapshot
directory while computing its SHA-256 digest and verifying that the source file
did not change during acquisition. When the caller passes `rules_path`, REA
first copies the rules into the same snapshot the same way, hashing each file:
a rule file is copied as is, and for a rules directory REA copies every file
capa would load from it, at the same relative path. Like capa, it walks the
directory without following directory links, skips any directory whose name
contains `.git`, and takes only files ending in `.yml`. A linked `.yml` file
is copied from its resolved target under the link's own relative name, so the
rule set names it as capa does. A directory with more
rule files than `max_rule_files` (default 20000) is refused on `rules_path`
before any file is copied. All staged rule files share one `max_rule_bytes`
allowance (default 64 MiB), checked before and while each file is copied. It
then runs:

```text
capa -j -q [-r <snapshot_rules_path>] [-f <format>] <snapshot_path>
```

The command is started directly with an argument list, never through a shell,
with its working directory at the root of the snapshot's filesystem and with
`LC_ALL=C` and `LANG=C`. `rules_path` and `format` are passed only when the
caller selects them; without `format`, capa detects the file format, and
`sc32`/`sc64` select raw 32- or 64-bit shellcode. capa reads only the snapshot
files bound to the reported digests. Before reporting, REA verifies that no
snapshot file changed during the run and removes the snapshot. Cleanup that cannot be proven is
retained and retried before the next run and on close.

capa's stdout is parsed as one JSON result document once the command exits.
Unknown fields are ignored; a document without the fields below fails with a
provider output error instead of a partial result.

## Observations

- `artifact`: the analyzed path, SHA-256, and byte length.
- `rules_path`: the caller's `rules_path`, or `null` when capa used its own
  rules. `format` is the caller's `format`, or `null`.
- `rule_set`: the staged rules capa read, or `null` when capa used its own
  rules. `files` and `bytes` count the staged rule files. `sha256` is the
  SHA-256 of a manifest with one line per staged file: the file's SHA-256, two
  spaces, and its path relative to `rules_path` with `/` separators, each line
  ending in a newline, sorted by path. A single rule file is listed by its file
  name. A path that contains a backslash, newline, or carriage return is
  escaped as `\\`, `\n`, or `\r`, and its line starts with a backslash. This is
  the `sha256sum` line format, so the digest can be recomputed from a copy of
  the same rules.
- `capa`: `version`, `flavor` (`static` or `dynamic`), and the `format`,
  `arch`, `os`, and `base_address` capa detected.
- `rules`: each matched rule with `name`, `namespace`, `scopes` (`static` and
  `dynamic`), `attack` entries (`id`, `tactic`, `technique`, `subtechnique`),
  `mbc` entries (`id`, `objective`, `behavior`, `method`), `match_count`, and
  `match_addresses`. Each address keeps capa's `type` (for example `absolute`
  for a virtual address, `file` for a file offset, or a .NET token type) and
  its numeric `value`; a value shape REA cannot carry exactly is `null`.
- `coverage`: `matched_rules`, `library_rules`, `match_addresses`,
  `listed_match_addresses`, and `file_limitation_rules`.

Library and subscope rules, which capa uses as building blocks and hides from
its own reports, are counted in `coverage.library_rules` and not listed. Rules
that did not match are absent.

## Packed, installer and AutoIt files

capa has file-limitation rules (namespace `internal/limitation/static` or
`internal/limitation/dynamic` in capa-rules) for packed, installer, AutoIt,
AutoHotkey, Visual Basic and similar files whose program code static analysis
cannot see. Without `-j`, capa stops with exit 14 on such a file. Because REA
always passes `-j`, capa instead logs the rule's description as warnings,
reports the matched rule in its JSON document, and exits 0.

REA does not list a file-limitation rule as a capability. The call succeeds,
`coverage.file_limitation_rules` names each matched rule, `coverage.status` is
`partial`, and a limitation names the rule and capa's reason, for example
`This sample appears to be packed.` The listed matches may
describe the packer or wrapper rather than the program; unpack or extract the
program and analyze that file.

## Limits

| Control                | Setting                     | Launch seed                     | Default  | Range             |
| ---------------------- | --------------------------- | ------------------------------- | -------- | ----------------- |
| `command_timeout_ms`   | `capa.command_timeout_ms`   | `REA_CAPA_COMMAND_TIMEOUT_MS`   | 600000   | 1 to 2147483647   |
| `max_output_bytes`     | `capa.max_output_bytes`     | `REA_CAPA_MAX_OUTPUT_BYTES`     | 67108864 | 4096 to 536870888 |
| `max_matches_per_rule` | `capa.max_matches_per_rule` | `REA_CAPA_MAX_MATCHES_PER_RULE` | 16       | 1 to 100000       |
| `max_file_bytes`       | none (per call only)        | none                            | 512 MiB  | 1 byte to 16 GiB  |
| `max_rule_files`       | none (per call only)        | none                            | 20000    | 1 to 1000000      |
| `max_rule_bytes`       | none (per call only)        | none                            | 64 MiB   | 1 byte to 4 GiB   |

A call argument wins over a runtime override from `update_analysis_settings`,
which wins over the launch seed, which wins over the default. `limits` in the
result reports each value and its source. An invalid launch seed is refused
rather than replaced by the default.

- `command_timeout_ms` bounds the capa process. capa disassembles the whole
  file before matching, so large files take minutes. When the deadline
  elapses, REA stops the process group and the call fails with a timeout that
  names the setting.
- `max_output_bytes` bounds the stdout REA parses and the stderr it keeps.
  Output beyond it stops the run with a resource error that names the setting.
- `max_matches_per_rule` bounds the addresses listed for each rule. Later
  addresses are still counted in `match_count` and `coverage`, so
  `coverage.status` is `partial` and a limitation states how many are unlisted.
- `max_file_bytes` bounds the analyzed file. capa loads the whole file into
  memory. It does not apply to rule files.
- `max_rule_files` bounds the rule files staged from one `rules_path`
  directory, so it bounds the copy-and-hash staging work; a directory beyond
  it is refused on `rules_path` with `details.limit` naming `max_rule_files`.
  It also bounds the walk itself: REA examines at most four directory entries
  per allowed rule file plus 1024, counting other files and subdirectories,
  so a large tree with few rules is refused the same way.
  Raise it for one large rules checkout, or select a smaller directory.
- `max_rule_bytes` bounds the total bytes copied from `rules_path` into the
  private snapshot, shared by every rule file, so a large rules directory
  cannot fill the temporary filesystem before capa runs. A rule file that would
  take the total past it is refused on `rules_path` with `details.limit` naming
  `max_rule_bytes`. It reports `required_value` only when the refused file is
  the last one selected, where the total is known; otherwise the total is not
  yet measured and no `required_value` is reported.

## Errors

- capa's exits for a corrupt file (13), an unsupported file type (16), an
  unsupported architecture (17), or an unsupported operating system (18) fail
  with `invalid_request` on `path`, carrying the last lines capa printed.
- capa's exits for missing rules (10) or an invalid rule (12) fail with
  `invalid_request` on `rules_path` when the caller selected rules, and with
  `capability_unavailable` when capa has no usable rules of its own.
- On Windows, `path` and `rules_path` must be drive-qualified or UNC paths.
- Cancellation stops the capa process group before the call returns. Cleanup
  that cannot be proven is retained and retried before the next run.

## What the Evidence does not establish

- Which capa implementation ran, beyond the version capa reported.
- Which bundled rules were loaded when `rules_path` is omitted: capa's own rules
  are not hashed into the Evidence.
- capa's bundled library-function signatures, and any compiled-rule cache capa
  keeps, are not bound to the Evidence.
- That the file lacks a capability capa did not match.
