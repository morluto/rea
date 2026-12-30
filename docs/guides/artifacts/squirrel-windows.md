# Squirrel.Windows installers and release packages

`inspect_squirrel_package` / `inspect-squirrel-package` reads a Windows app
installer built with Squirrel.Windows (often an Electron app's `Setup.exe`), a
release package (`.nupkg`), or a `RELEASES` file. It
reports what the installer carries, which app is packaged, and whether the
release list matches the package files next to it.

Nothing is run. REA does not start `Setup.exe` or `Update.exe`, does not apply
delta packages, and does not contact an update server.

```bash
rea inspect-squirrel-package /absolute/path/to/DemoSetup.exe --json
```

The same command accepts a package or a `RELEASES` file:

```bash
rea inspect-squirrel-package /absolute/path/to/releases/RELEASES --json
```

With `--detail summary --evidence_output /absolute/path/squirrel.json`, the CLI
saves the complete Evidence as a new bundle and prints a summary with the
input kind, flavor, payload location, package identities, release check counts,
coverage, and limitation count. `packages` holds the leading packages that fit a
fixed share of the summary as `items`, and counts the rest in `omitted`. MCP `detail: "summary"` returns the same summary
and keeps the complete Evidence in the session. With `detail` omitted, complete
Evidence is returned when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget),
and the summary otherwise.

MCP requires an absolute filesystem path:

```json
{
  "name": "inspect_squirrel_package",
  "arguments": { "path": "/artifacts/DemoSetup.exe" }
}
```

## What the input is

`kind` is chosen from the file's leading bytes, not its name:

- `setup`: a PE image (`MZ`), read as an installer stub.
- `package`: a ZIP, read as a NuGet-format release package.
- `releases`: anything else, read as `RELEASES` text. A file with no valid
  `SHA1 filename size` line is refused.

`flavor` is `squirrel` when the app sits under `lib/net45/`, `velopack` when it
sits under `lib/app/` or the release list is named `RELEASES-<channel>`, and
`unknown` otherwise.

## Setup.exe

Squirrel's Setup stub stores its bundle ZIP in the PE resource with type
`"DATA"` and ID 131. `setup.payload` reports where the payload starts
(`offset`), its length (`bytes`), its SHA-256, `location` (`resource` or
`overlay`), and `found_by`, which names how it was located. Only the PE headers,
the resource directories on that path, and the payload itself are read.

When the resource is absent, a ZIP that starts the PE overlay is read instead.
Velopack appends its package there; such a payload has `content: "package"` and
is reported as one package. A Squirrel bundle has `content: "bundle"`, and
`setup.members` lists its members with a role: `update-exe`, `releases`,
`full-package`, `delta-package`, or `other`.

A PE with neither payload succeeds with `payload: null`, coverage `unknown`,
and a limitation saying the installer layout is unknown. A `DATA/131` resource
that is not a ZIP is not read as a bundle and is named in a limitation. An image
whose section data runs past the end of the file fails as truncated rather than
reporting part of an app, and so does a payload cut before its ZIP directory.
ZIP offsets in those failures and in `limitations` count from the start of the
payload, not of the file.

Only one payload is read. When the `DATA/131` resource has more language entries,
or a ZIP also starts the overlay, coverage is `partial` and a limitation names
what was not read. When the resource tree or the overlay cannot be read, coverage
is `unknown`. A `squirrel-setup` inventory from `inspect_artifact` keeps these
limitations and reports `unknown` coverage.

## Packages

Each entry in `packages` gives the package file `name`, where it came from
(`setup-bundle` for a package inside an installer, `selected-file` for the
selected `.nupkg`), its SHA-1 and size, `kind`
(`delta` for `-delta.nupkg`, `full` for other `.nupkg` names, or `unknown`
for other names), and `identity` (`id`, `version`) from the `.nuspec`, read by the same reader as
[NuGet packages](../managed/nuget-nupkg.md).

`app_root` and `app_files` list the app folder (`lib/net45/` or `lib/app/`).
`electron` names an Electron app's `resources/app.asar` or unpacked
`resources/app/` directory and its `package.json` when present; otherwise it is
`null`. Each file, folder and delta part has a `path` with `/` separators and the
`name` the package stores, which can use `\`. When a `.nupkg` is inventoried or
extracted, a name that a Windows tool wrote with only `\` separators is listed
with `/`, and `source_path` keeps the stored name. Members of a Setup bundle are
listed under their stored names.

For a delta package, `delta_parts` lists each `.bsdiff`, `.zsdiff`, `.diff`, and
`.shasum` member with the app file it targets. The parts are listed, not applied.

## RELEASES

`releases.entries` lists each line as Squirrel reads it: `sha1` (lowercase),
`filename`, `size`, `kind`, the 1-based `line`, and `staging_percentage` from a
trailing `# N%`. Comments are ignored. Lines that do not match are listed by
number in `malformed_lines`.

Each entry's `check.status` compares the line against the package it names:

- `match`: SHA-1 and size agree.
- `sha1-mismatch` or `size-mismatch`: the file differs; `observed_sha1` and
  `observed_bytes` give what was read.
- `missing`: no such file.
- `not-checked`: the name is a URL or path, the entry is not a regular file, or
  it is larger than what remains of `max_file_bytes`, one total for the
  selected file and every package checked.

A `RELEASES` file is checked against package files in its own directory. A
`RELEASES` inside a Setup bundle is checked against the bundle member in its own
folder; an encrypted member or a name several members share is `not-checked`.
Each named file is read once, however many lines name it. Malformed or unchecked
lines make coverage `partial`. A bundled `RELEASES` that is not UTF-8 text is
reported in `limitations` with `releases` null and coverage `partial`; the
packages beside it are still reported.

## Electron hand-off

To analyze the packaged Electron app:

1. Get the full package out of the installer. The step depends on
   `setup.payload.location`:
   - `resource`: extract the package with `extract_artifact`. The installer's
     bundle members appear in `inspect_artifact` under the `squirrel-setup`
     format.
   - `overlay`, as in a Velopack installer: `extract_artifact` does not open
     this layout. Copy `setup.payload.bytes` bytes starting at
     `setup.payload.offset` into a `.nupkg` file.
2. Extract `resources/app.asar` (or the `resources/app/` folder) under the
   package's `app_root` from that `.nupkg` with `extract_artifact`.
3. Run `analyze_javascript_application` on the extracted app.

## Limits and failures

| Budget               | Default | Maximum   | Scope                                              |
| -------------------- | ------- | --------- | -------------------------------------------------- |
| `max_file_bytes`     | 1 GiB   | 4 GiB - 1 | Selected file and all sibling packages, together   |
| `max_entries`        | 16384   | 262144    | ZIP members of a bundle and its packages, together |
| `max_package_bytes`  | 512 MiB | 1 GiB     | One package expanded from a Setup bundle           |
| `max_releases_bytes` | 4 MiB   | 64 MiB    | One RELEASES file or bundled RELEASES member       |

Exceeding a budget fails with that budget's parameter and effective value so the
call can be retried with a larger value. The PE resource walk and the `.nuspec` read
use fixed allowances that no parameter raises. So does the total expanded from one
bundle: its members and the metadata of each bundled package share 500 times the
bundle's size, at least 256 MiB. Invalid ZIP input fails without a
partial inventory. Encrypted members are listed and not read.

This workflow does not verify Authenticode signatures (see
[PE certificates](../../pe-certificates.md)), run installer logic, or decide
which release Update.exe would install. Publisher-provided names and versions do
not establish that a package is safe.
