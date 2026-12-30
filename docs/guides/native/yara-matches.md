# YARA rule matches

`inspect_yara_matches` / `inspect-yara-matches` scans one selected local file
with YARA rule files that the caller supplies, using the `yara` command
(YARA 4.x) or the `yr` command (YARA-X) installed on the host. It reports the
matching rules with their tags, metadata, and string match offsets, bound to
the SHA-256 of the scanned file and of each rule file. The file is read, never executed. REA ships no rules,
installs nothing, and downloads nothing.

```bash
rea inspect-yara-matches /absolute/path/to/sample.bin \
  --rule-paths /absolute/path/to/packers.yar --json
```

Repeat `--rule-paths` to compile several rule files together, in the order
given. The CLI resolves relative paths against the caller's working directory.
MCP requires absolute paths and preserves the exact selection. There is no
artifact-id input: to scan a file pulled out of an archive or bundle, pass the
path of the extracted file.

```json
{
  "name": "inspect_yara_matches",
  "arguments": {
    "path": "/artifacts/sample.bin",
    "rule_paths": ["/rules/packers.yar", "/rules/crypto.yar"]
  }
}
```

## Setup

Install YARA-X or YARA 4.x. On macOS with Homebrew, run:

```bash
brew install yara-x
```

Elsewhere, use your package manager, the
[YARA-X releases](https://github.com/VirusTotal/yara-x/releases), or the
[YARA releases](https://github.com/VirusTotal/yara/releases). With YARA-X's
`yr` on `PATH`, nothing needs to be configured. REA selects the command in
this order:

1. `REA_YARA_COMMAND`, when set, names the executable.
2. Otherwise `yara` on `PATH`.
3. Otherwise `yr` on `PATH`.

`PATH` is the one REA was started with. Use absolute directories on
POSIX systems. REA resolves relative `PATH` entries from `/`, so a shell
can find `./tools/yr` through `PATH=tools:$PATH` while REA cannot find that
copy. An explicit relative command containing a slash resolves from the
caller's working directory instead.

```sh
REA_YARA_COMMAND=./tools/yr rea inspect-yara-matches ./sample.bin --rule-paths ./packers.yar --json
```

For an MCP client that may start elsewhere, set `REA_YARA_COMMAND` to
an absolute path such as `/opt/homebrew/bin/yr`. To restore discovery,
unset the variable. An empty value returns `capability_unavailable`.

REA chooses the implementation from the executable's file name: a file named
`yr` (on Windows, `yr` with any extension, in any case) runs as YARA-X, and any
other name runs as YARA 4.x. A YARA-X executable renamed to something else, or
a YARA 4.x executable named `yr`, fails with a usage or provider output error
rather than producing a result. REA does not probe the command's version. The
Evidence records the provider as `yara.command` named `yara command` or
`YARA-X yr command`, with no version, and the report's `implementation` field
is `yara` or `yara-x`.

When the command cannot be found or started, the call fails with
`capability_unavailable` and the remediation names `brew install yara-x` and
`REA_YARA_COMMAND`. Other tools are unaffected.

## How the scan runs

REA streams each rule file and the scanned file into an owned private temporary
snapshot directory while computing each file's SHA-256 digest and verifying that
the source file did not change during acquisition. A rule file with an
`include` directive is refused before yara starts (see [Errors](#errors)), so
yara compiles only the hashed snapshot files. It then runs, for YARA 4.x:

```text
yara -s -L -m -g -q [-f] rea:<snapshot_rule_path>... <snapshot_target_path>
```

and for YARA-X:

```text
yr scan --output-format=ndjson --print-strings=512 --print-meta --print-tags \
  --disable-console-logs [--fast-scan] rea:<snapshot_rule_path>... <snapshot_target_path>
```

The command is started directly with an argument list, never through a shell,
with its working directory at the root of the snapshot's filesystem. `-f` (or
`--fast-scan`) is added when `fast_scan` is true. The child runs with
`LC_ALL=C` and `LANG=C`.
Each rule argument carries a `rea:` namespace prefix so yara never splits a path
containing `:` into `NAMESPACE:FILE`. Match output names rules without the
namespace, and REA maps compile diagnostics and warnings back to the caller's
selected paths. Paths that contain a line break are refused, because yara's
output is line oriented.

Because yara reads only the owned snapshot files bound to the computed SHA-256
digests, concurrent renames or replacements of the caller's files or parent
directories after acquisition cannot attribute matches from different bytes to
the reported digests. Before reporting, REA verifies that none of the snapshot
files changed during the scan (failing with `artifact_changed` if one did) and
removes the snapshot directory. Cleanup that cannot be proven is retained and
retried before the next scan and on close.

YARA output is parsed as it streams. For YARA 4.x, rule lines must name the
scanned path, and every string line must follow a rule line. For YARA-X, stdout
must be at most one JSON record for the scanned path, with only the rule and
pattern-match fields `yr` 1.25 emits. Anything else fails with a
provider output error instead of a partial result.

YARA-X reports an error while scanning the file (for example when it cannot
read it) on stderr and still exits 0. REA treats any error yr reports as a
failed scan: the call fails with a provider error that lists yr's messages,
because the matches would be incomplete.

## Observations

`artifact` gives the scanned path, SHA-256, and byte length. `rule_files` gives
the same for each rule file, in the order passed to yara.

Each entry in `matches` has:

- `rule`: the rule identifier.
- `tags`: the rule's tags in declaration order.
- `meta`: each metadata entry with its `identifier`, `type` (`string`,
  `integer`, `boolean`, `bytes`, or, for YARA-X only, `float`), and `value`. A
  string value that is not valid UTF-8 is reported as `bytes` with lowercase
  hex. An integer outside the safe JSON range is reported as decimal text.
- `string_match_count`: every string match yara reported for the rule.
- `strings`: the listed string matches, each with `identifier`, `file_offset`,
  `length`, and `data`. `data` is the implementation's display text of at most
  the first 512 matched bytes. YARA 4.x prints printable ASCII with `\xNN`
  escapes for text and regex strings, and spaced hex for hex strings. YARA-X
  prints printable ASCII with backslash escapes for every kind of pattern,
  followed by ` ... N more bytes` when it shortened the match; REA derives
  `length` from that text, because YARA-X's JSON output carries no length.
  YARA-X's `length` is the full match length. YARA 4.x reports a match longer
  than 512 bytes as 512 long (yara 4.6.0 reported a 600-byte match as 512).
  Read `length` bytes at `file_offset` from the artifact for the exact bytes.

Rules that did not match are absent. `warnings` holds the warning lines yara
printed, such as slow-string warnings, verbatim, followed by any other stderr
line that matches none of yara's documented diagnostic forms. For YARA-X each
warning is yr's whole multi-line warning block. YARA-X reads
`~/.yara-x.toml`, which can disable warnings; REA does not override it.

## Limits

| Control              | Setting                   | Launch seed                   | Default  | Range              |
| -------------------- | ------------------------- | ----------------------------- | -------- | ------------------ |
| `command_timeout_ms` | `yara.command_timeout_ms` | `REA_YARA_COMMAND_TIMEOUT_MS` | 60000    | 1 to 2147483647    |
| `max_output_bytes`   | `yara.max_output_bytes`   | `REA_YARA_MAX_OUTPUT_BYTES`   | 67108864 | 4096 to 1073741824 |
| `max_matches`        | `yara.max_matches`        | `REA_YARA_MAX_MATCHES`        | 256      | 1 to 100000        |
| `max_file_bytes`     | none (per call only)      | none                          | 2 GiB    | 1 byte to 64 GiB   |

A call argument wins over a runtime override from `update_analysis_settings`,
which wins over the launch seed, which wins over the default. `limits` in the
result reports each value and its source. An invalid launch seed is refused
rather than replaced by the default.

- `command_timeout_ms` bounds the yara process. When it elapses, REA stops the
  process group and the call fails with a timeout that names the setting.
- `max_output_bytes` bounds the stdout REA parses and the stderr it keeps.
  Output beyond it stops the scan with a resource error that names the
  setting. YARA-X's JSON output spends more bytes per match than YARA 4.x's
  text, so the same limit admits fewer YARA-X matches.
- `max_matches` bounds the string matches listed across all rules. Later
  matches are still counted in `string_match_count` and `coverage`, so
  `coverage.status` is `partial` and a limitation states how many are unlisted.
  Raise `max_matches` to list them.
- `max_file_bytes` bounds the scanned file and each rule file. If a file
  exceeds the selected budget but fits within 64 GiB, `details.limit.required_value`
  gives the byte count for that file. A larger file reports `fixed_ceiling`
  without a parameter retry. The scanner does not start in either case.
- At most 64 rule files can be passed in one call.

`fast_scan` passes `-f` to YARA 4.x or `--fast-scan` to YARA-X. The engines
may omit repeat matches when the rule can be evaluated with the matches
already found. Treat reported string match counts as lower bounds.

## Errors

- A rule file with an `include` directive fails with `invalid_request` before
  yara starts. yara reads an included file while it compiles, outside the
  hashed snapshot, so its rules would not be bound to the Evidence. Each issue
  names the rule file (`rule_paths[i]`), the line and byte column of the
  directive, and its path; `diagnostics.include_directives` lists them per rule
  file, up to 32 each, with a `total`. To use the included rules, remove the
  directive and pass the included file as another `rule_paths` entry, or
  inline its rules: rules in different selected files can refer to each other.
  Detection follows the selected implementation's lexer, so `include` inside a
  comment, string, regular expression or longer identifier is not a directive,
  while a directive inside a rule body is. Under YARA-X, `include` is a
  reserved keyword: it is a directive wherever it appears as a token, including
  when a newline, comment or non-ASCII whitespace separates it from its path,
  or when no path follows (reported with a `null` path). The YARA-X detection
  agrees with `yr` on every rule file that compiles. `yr` keeps reading after
  a syntax error, so in a rule file that does not compile it can open an
  include that REA did not detect; the call still fails as a compile error
  with no matches, and the diagnostics may quote the included file.
- A rule file that yara cannot compile fails with `invalid_request`. Each issue
  names the rule file (`rule_paths[i]` when it is one of the selected files, or
  `rule_paths` when yara named another file), the line, the rule when yara
  named one, and yara's message. `diagnostics.compile_errors` records each
  error with a `kind` read from the message text (yara 4.x's, or the title of
  YARA-X's `error[E…]` block with its primary label): `syntax`,
  `undefined` (an undefined identifier or string, or an unknown module),
  `duplicate` (a duplicated rule, string, tag, or metadata identifier),
  `unreadable_file`, or `other`. When a file name or message itself contains
  `(N): ` and yara's text cannot be split into one file and line, `source` and
  `line` are `null` and `message` keeps the whole text. The remediation gives
  one repair per kind present. Rules that need external variables (`-d`) or module data cannot be
  compiled by this tool. Stderr lines that match no documented form are kept
  in `diagnostics.unrecognized_stderr_lines`.
- A missing or unreadable rule file is refused before yara starts.
- Cancellation stops the yara process group before the call returns. Cleanup
  that cannot be proven is retained and retried before the next scan.

## YARA 4.x and YARA-X compared

Running the same rule files and target through REA with yara 4.6.0 and yr
1.25.0 gives the same matching rules in the same order, the same tags,
metadata, string match counts, string identifiers and offsets, and the same
`data` for text and regex patterns. Private rules are absent from both, and
rules in different selected files can refer to each other in both. They
differ in:

- `length` above 512 bytes, and `data` for hex patterns, as described under
  [Observations](#observations).
- `warnings`: yara prints one line per warning; yr prints a multi-line block,
  and warns about more (for example a condition that is always true).
- Compile errors: the `kind`, rule file and line agree, but the message text
  differs, yr does not name the rule (`rule` is `null`), and for a syntax
  error at the end of a file yr gives the line where the file ends and yara
  gives line 0.
- `fast_scan`: the engines can omit different repeat matches. Reported counts
  may differ and are lower bounds.
- `meta` of type `float` exists only in YARA-X.

## What the Evidence does not establish

- Which yara version ran. The implementation is inferred from the executable's
  file name, not verified.
- Module data yara read; only the selected rule files are hashed.
- Why a rule did not match.
