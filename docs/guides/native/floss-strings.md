# FLOSS strings

`inspect_floss_strings` / `inspect-floss-strings` runs the FLOSS command
installed on the host against one selected local file and reports the strings
the file builds at run time: stack strings, tight strings and strings produced
by decoding routines. FLOSS recovers them by emulating candidate functions, so
each string comes with the function, program counter or decoding routine that
produced it. The result is bound to the SHA-256 of the analyzed file and to the
FLOSS version FLOSS reports. The file is never executed natively. REA installs
nothing and downloads nothing.

Use it when a binary's static strings look sparse, or when decompiled code
assembles a string byte by byte. `list_strings` and `search_strings` already
cover strings stored as bytes, so the default skips FLOSS's static strings.

```bash
rea inspect-floss-strings /absolute/path/to/sample.exe --json
rea inspect-floss-strings /absolute/path/to/payload.bin \
  --string-types stack --string-types tight --min-length 6 --target-format sc64 --json
```

The CLI names the `format` input `--target-format`, because `--format` selects
the CLI output format. The CLI resolves relative paths against the caller's
working directory. MCP requires absolute paths and preserves the exact
selection. There is no
artifact-id input: to analyze a file pulled out of an archive or bundle, pass
the path of the extracted file.

```json
{
  "name": "inspect_floss_strings",
  "arguments": { "path": "/artifacts/sample.exe" }
}
```

## Setup

Install FLOSS 2.1 or later, from the standalone release binaries or with
`pip install flare-floss`, then put `floss` on `PATH` or set
`REA_FLOSS_COMMAND` to the executable. REA runs that command and does not
verify its implementation; the Evidence records the version FLOSS printed in
its result document.

When the command cannot be found or started, the call fails with
`capability_unavailable` and the remediation names `REA_FLOSS_COMMAND`. Other
tools are unaffected.

## How the analysis runs

REA streams the selected file into an owned private temporary snapshot
directory while computing its SHA-256 digest and verifying that the source file
did not change during acquisition. It then runs:

```text
floss -j --large-file -n <min_length> [-f <format>] --only <string_types>... -- <snapshot_path>
```

The command is started directly with an argument list, never through a shell,
with its working directory at the root of the snapshot's filesystem and with
`LC_ALL=C` and `LANG=C`. `string_types` defaults to `stack`, `tight` and
`decoded`, and is passed in that canonical order. `min_length` defaults to 4.
`format` is passed only when the caller selects it; `sc32` and `sc64` select
raw 32- or 64-bit shellcode. FLOSS reads only the snapshot bound to the
reported digest. Before reporting, REA verifies that the snapshot did not
change during the run and removes it. Cleanup that cannot be proven is
retained and retried before the next run and on close.

FLOSS's stdout is parsed as one JSON result document once the command exits.
Unknown fields are ignored; a document without the fields below fails with a
provider output error instead of a partial result.

## Observations

- `artifact`: the analyzed path, SHA-256, and byte length.
- `string_types`, `min_length` and `format`: the selection FLOSS ran with.
- `floss`: `version`, `imagebase`, `min_length`, `language`, and the total
  `runtime_seconds` FLOSS reported.
- `classes`: one entry per requested class with `examined`, `count`,
  `listed`, and `runtime_seconds`. `examined: false`
  means FLOSS did not run that class for this file (for example decoding on a
  format it does not emulate), so a count of 0 is not evidence of absence.
- `strings`: each listed string with its `type`, `string`, and `encoding`.
  Stack and tight strings carry the `function` that built them, the
  `program_counter` where FLOSS extracted them, and the stack frame `offset`.
  Static strings carry their file `offset`. Decoded strings carry the
  `decoding_routine`, its call site `decoded_at`, and the `address` and
  `address_type` where the decoded bytes were written. Fields that do not
  apply to a class are `null`.
- `coverage`: `strings` (every string FLOSS reported for the requested
  classes) and `listed_strings`.

## Limits

| Control              | Setting                    | Launch seed                    | Default  | Range              |
| -------------------- | -------------------------- | ------------------------------ | -------- | ------------------ |
| `command_timeout_ms` | `floss.command_timeout_ms` | `REA_FLOSS_COMMAND_TIMEOUT_MS` | 600000   | 1 to 2147483647    |
| `max_output_bytes`   | `floss.max_output_bytes`   | `REA_FLOSS_MAX_OUTPUT_BYTES`   | 67108864 | 4096 to 1073741824 |
| `max_strings`        | `floss.max_strings`        | `REA_FLOSS_MAX_STRINGS`        | 2000     | 1 to 1000000       |
| `max_file_bytes`     | none (per call only)       | none                           | 512 MiB  | 1 byte to 16 GiB   |

A call argument wins over a runtime override from `update_analysis_settings`,
which wins over the launch seed, which wins over the default. `limits` in the
result reports each value and its source. An invalid launch seed is refused
rather than replaced by the default.

- `command_timeout_ms` bounds the FLOSS process. Emulation on a large PE can
  take minutes; narrowing `string_types` shortens it. When the deadline
  elapses, REA stops the process group and the call fails with a timeout that
  names the setting.
- `max_output_bytes` bounds the stdout REA parses and the stderr it keeps.
  Output beyond it stops the run with a resource error that names the setting.
- `max_strings` bounds the strings listed across all classes, in class order.
  Later strings are still counted in `classes` and `coverage`, so
  `coverage.status` is `partial` and a limitation states how many are unlisted.
  Coverage is also `partial` when a requested class was not examined.
- `max_file_bytes` bounds the analyzed file. REA passes FLOSS
  `--large-file`, so FLOSS's own 16 MiB guard on stack, tight and decoded
  strings does not apply; larger files take longer and stay bounded by
  `command_timeout_ms`.

## Errors

- When FLOSS stops with its own refusal (`failed to analyze sample:` because
  the file is not PE or ELF, or vivisect has no loader for it), the call fails
  with `invalid_request` on `path`, carrying the last lines FLOSS printed. Pass `format` `sc32` or `sc64` for
  shellcode, or `string_types` `["static"]` to list only stored strings.
- Any other FLOSS failure, including a vivisect or emulator traceback on a
  damaged file, is a provider failure that keeps FLOSS's last stderr lines in
  `diagnostics.stderr_tail`.
- On Windows, `path` must be drive-qualified or UNC.
- Cancellation stops the FLOSS process group before the call returns. Cleanup
  that cannot be proven is retained and retried before the next run.

## What the Evidence does not establish

- Which FLOSS implementation ran, beyond the version FLOSS reported.
- That the file builds no other strings: FLOSS emulates candidate functions,
  and a string built on a path it did not emulate is not recovered.
