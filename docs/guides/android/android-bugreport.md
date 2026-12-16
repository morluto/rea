# Android bugreport inspection

`inspect_android_bugreport` / `inspect-android-bugreport` reads one selected
local bugreport ZIP, as written by `adb bugreport` or
[`collect_adb_bugreport`](adb-device-analysis.md), and returns an index of it:
the device build header, every dumpstate section and `dumpsys` service dump
with its position in the main report, and a contents inventory. It needs no
device, ADB, shell or network.

```bash
rea inspect-android-bugreport /absolute/path/to/bugreport-device-2026-01-01-00-00-00.zip --json
```

A bugreport's main text report is often tens of megabytes. The index tells an
agent where each part is, so it can read one section's text instead of the
whole report.

With `--detail summary --evidence_output /absolute/path/bugreport.json`, the CLI
saves the complete Evidence as a new bundle and prints a summary view with the
header, coverage, counts of sections, service dumps, tombstones, ANR traces and
contents, and the ten sections with the longest printed durations. MCP
`detail: "summary"` returns the same summary and retains the complete Evidence
in the session. With `detail` omitted, complete Evidence is returned when it
fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget),
and the summary otherwise; `detail: "complete"` always returns everything.

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_android_bugreport",
  "arguments": { "path": "/artifacts/bugreport-device-2026-01-01-00-00-00.zip" }
}
```

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.

`format_version` is the text of `version.txt`, or `null` when that member is
absent or cannot be read.

`main_report` names the dumpstate text report that was scanned, its expanded
byte length and line count, and how it was selected. `name` is the member's
name as stored in the ZIP. `path` is its logical path under the artifact
inventory's rules (leading `./` removed, Unicode NFC, backslashes kept as
ordinary characters), so it equals the `logical_path` that `inspect_artifact`
reports for the same member. `main-entry` means the
archive's `main_entry.txt` named it. `single-candidate` means `main_entry.txt`
was not usable and exactly one `bugreport-*.txt` member sits at the archive
root. Otherwise `main_report` is `null`, nothing is scanned, coverage is
`partial`, and the inventory still succeeds with a limitation.

`header` reports the fields dumpstate prints before its first section, as
printed: `dumpstate_time`, `build`, `build_fingerprint`, `bootloader`, `radio`,
`network`, `sdk_version`, `kernel`, `uptime`, `format_version` and
`dumpstate_info`. A field that was not printed is `null`. A field printed with
bytes that are not valid UTF-8 is also `null` and named in a limitation, with
`partial` coverage; no substituted character is stored as if the device had
written it. The kernel command
line and boot configuration are not copied into the header; they remain in the
report text.

`sections` lists each `------ TITLE (command) ------` heading in report order
with its `title`, `command` (`null` when the heading has none), 1-based `line`,
`byte_offset` in the expanded report, `line_count` and `byte_length` up to the
next heading, and `duration_seconds` from dumpstate's own
`was the duration of 'TITLE'` line. Titles repeat: a device prints one
`BLOCK STAT` section per block device.

`services` lists each `DUMP OF SERVICE` heading with its `name`, `priority`
(`CRITICAL`, `HIGH` or `NORMAL` when dumpsys printed one), the index of the
containing section, the same position fields, and the duration dumpsys printed.
A service dump ends at the next service dump or section heading.

`unmatched_durations` lists section duration lines whose title has no earlier
heading still waiting for one. dumpstate prints these for work that writes no
section of its own, such as `DUMPSYS CRITICAL PROTO` or `for_each_pid`.

`contents` lists file ZIP members with the stored ZIP `name`, a logical `path`
under the same inventory rules,
uncompressed and compressed sizes, an `encrypted` flag, and a `path`-derived
`role`:

| Role              | Members                                         |
| ----------------- | ----------------------------------------------- |
| `main-report`     | The scanned dumpstate report                    |
| `main-entry`      | `main_entry.txt`                                |
| `version`         | `version.txt`                                   |
| `dumpstate-log`   | `dumpstate_log.txt`                             |
| `tombstone`       | Files under `FS/data/tombstones/`               |
| `anr-trace`       | Files under `FS/data/anr/`                      |
| `filesystem-copy` | Other files under `FS/`, copied from the device |
| `proto`           | Files under `proto/`                            |
| `other`           | Anything else, such as `visible_windows.zip`    |

Only `version.txt`, `main_entry.txt` and the main report are read. Other
members are listed.

## Reading a section's text

The index gives positions, not text, and this tool does not open the archive as
the session's target. To read a section, extract the main report through the
artifact tools, which select members by inventory ID, not by path.

With the CLI:

```bash
# 1. Inventory the archive; find the entry whose logical_path equals
#    main_report.path and copy its occurrence_id (occ_...).
rea inspect-artifact /absolute/path/to/bugreport.zip --json

# 2. Extract that one member to a new directory.
rea extract-artifact /absolute/path/to/bugreport.zip \
  --occurrence-id occ_... --output-root /absolute/path/to/extracted --json
```

Over MCP:

1. Call `open_binary` with the bugreport ZIP's path, so it is the active target.
   `extract_artifact` reads the active target; without this step it would read
   whatever was opened before.
2. Call `inspect_artifact` and find the entry whose `logical_path` equals
   `main_report.path`. Take its `occurrence_id`.
3. Call `extract_artifact` with `occurrence_ids: ["occ_..."]` and an
   `output_root` that does not exist yet.

Then read `byte_length` bytes at `byte_offset` of the extracted file, or the
`line_count` lines starting at `line`. Offsets are in the expanded report, which
is the file extraction writes.

## What the index does not establish

Sections and service dumps are recognized by the line forms dumpstate and
dumpsys print around their output. A body line of the same form is indexed as
one. Section bodies are not interpreted: packages, battery statistics, logcat
lines, ANR traces and tombstones are not parsed. A duration line is paired with
the most recent earlier heading of the same title or service that has none yet.

A bugreport is what the device wrote when it was collected. It is not the
device's current state or its complete history, and the presence of a package
or process in it does not establish what a person did.

## Limits and failures

The selected file is limited to 256 MiB by default (512 MiB maximum). Inspection
streams the file in fixed chunks for SHA-256 verification and reads the ZIP
central directory and the main report over the same verified file handle without
buffering the archive or the report in memory. At most 4096 ZIP entries are
inventoried by default (65536 maximum).

`max_report_bytes` bounds the expanded main report that is scanned (1 GiB by
default, 4 GiB maximum). It bounds time, not memory. `max_records` bounds
sections, service dumps and unmatched durations together (16384 by default,
262144 maximum). Exceeding `max_entries`, `max_report_bytes` or `max_records`
fails without a partial result and names the control to raise.

`max_line_bytes` (4096 by default, 256 to 1 MiB) is how much of one report line
is kept to recognize a marker or header field. Longer lines are scanned past;
log lines are routinely longer and are unaffected. A line that begins like a
marker and is longer than the budget is not indexed, and a header field printed
on a longer line stays `null`: coverage is `partial` and a limitation gives the
marker count or names the fields. `version.txt` and `main_entry.txt` are read
under the same budget.

Invalid ZIP input, including a main report whose data fails its ZIP checksum,
fails without a partial inventory. A standalone dumpstate text file is not a ZIP
and is refused as an unrecognized format.

When the index is complete and a later step fails, such as a cancellation or an
error while the file is closed, the error still carries the completed Evidence
as its partial observation.

Evidence parameters retain only caller-selected controls; execution resolves omitted budgets from the documented defaults.
