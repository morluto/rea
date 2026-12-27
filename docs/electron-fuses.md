# Electron fuse state

`inspect_electron_fuses` / `inspect-electron-fuses` answers whether a packaged
Electron app will honor `--inspect` and `--inspect-brk`, `ELECTRON_RUN_AS_NODE`,
embedded ASAR integrity validation, and loading application code only from
`app.asar`. It reads the fuse wire stored in the Electron binary. It does not
launch the app, modify fuse bytes, or use the network.

```bash
rea inspect-electron-fuses /Applications/Example.app --json
```

The CLI resolves a relative path against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_electron_fuses",
  "arguments": { "path": "/Applications/Example.app" }
}
```

On POSIX hosts, the CLI preserves path components so symlinks are followed
before parent (`..`) steps. Bundle selections may end in `.` or parent steps
through real directories; a terminal parent step through a directory symlink
is rejected. Windows CLI paths retain native drive and separator resolution.

Check this before `observe_javascript_runtime` with `electron-main`. When
`EnableNodeCliInspectArguments` is disabled or removed, Electron ignores
Inspector flags, and a later target listing can simply show no main-process
target.

## What is read

On macOS, pass the `.app` bundle or the Electron Framework binary. Bundle and
framework selection first tries the top-level `Electron Framework` binary,
then `Versions/Current/Electron Framework`, then
`Versions/A/Electron Framework`. Symlinks are followed only while they stay
inside that framework.

An application built with its own Electron product name ships
`<product> Framework.framework` instead. ChatGPT, for example, ships
`Codex Framework.framework`. When a bundle has no
`Electron Framework.framework` but holds `app.asar`, `default_app.asar` or
`app/package.json` in its resources, REA reads the only framework named that
way. If there are several, pass the framework itself.

On Windows and Linux, pass the main Electron executable. The wire lives in
that executable rather than in `app.asar`.

The inline Evidence result contains:

- the selected path, the resolved regular file, its SHA-256, size, and container
  format (`mach-o`, `mach-o-universal`, `pe`, or `elf`);
- one slice entry for a thin Mach-O, PE, or ELF file, and one entry per slice of
  a universal Mach-O, with file-absolute `sentinel_offset` values. A 32-bit
  universal Mach-O can carry Apple's hidden ARM64 row immediately after the
  declared fat-architecture table. REA reports that row as an additional slice
  with `hidden: true`, after the declared slices, and scans it like any other
  slice; a wide 64-bit header has no hidden row;
- `wire_version`, `declared_length`, and ordered fuses `{ index, name, state, raw_byte }`;
- `sentinel_count`, including zero and more than one;
- `runtime_implications`, each marked `relationship: "derivation"` and tied to
  the fuse index it came from.

Version 1 names, in index order, are `RunAsNode`, `EnableCookieEncryption`,
`EnableNodeOptionsEnvironmentVariable`, `EnableNodeCliInspectArguments`,
`EnableEmbeddedAsarIntegrityValidation`, `OnlyLoadAppFromAsar`,
`LoadBrowserProcessSpecificV8Snapshot`, `GrantFileProtocolExtraPrivileges`,
and `WasmTrapHandlers`. An index past that table, or any index on another wire
version, keeps `name: null` and the raw byte.

Check `wire_version` before using a fuse state to predict Inspector behavior.
For example, a complete wire with fuse bytes `31 30 30 31` in hex reports
`state: "enabled"` at index 3 for both versions 1 and 2. With version 1,
REA names the fuse `EnableNodeCliInspectArguments` and reports the
`node_cli_inspect_arguments` outcome as `honored`. With version 2, the name
is `null` and that wire contributes no rows to `runtime_implications`.
The `complete` flag only tells you whether the declared wire was fully read.

Wire bytes are `0x30` disabled, `0x31` enabled, and `0x72` removed. Any other
byte is `unknown`. A removed fuse is not enabled: Inspector flags and
`ELECTRON_RUN_AS_NODE` are not honored, and application code is not restricted
to `app.asar`. On macOS and Windows, a removed or disabled
`EnableEmbeddedAsarIntegrityValidation` byte means embedded ASAR integrity is
not enforced, and an enabled byte means it is enforced. Electron compiles that
validation only on macOS and Windows. On a Linux ELF executable the observed
byte is preserved and the enforcement outcome is `unknown`.

## Unknown and multiple sentinels

No sentinel means the fuse state is unknown. It does not mean the fuses are
disabled. Check `complete` on each entry in `sentinels` before interpreting
`sentinel_count`. A slice ending at the end of the file can contain just the
first 4 to 31 bytes of the 32-byte sentinel. That prefix counts as one
sentinel with `complete: false`, `wire_version: null`, `declared_length: null`
and an empty `fuses` list. A shorter prefix or a prefix at the end of an
interior slice does not count.

A wire that continues past the slice is reported as truncated, with
only the fuse bytes that were present. Two or more sentinels in one slice are
all reported. REA does not pick one.

Fuse bytes do not prove that the application enables Inspector some other way,
for example through `app.commandLine` or a remote-debugging switch in
application code.

The selected file must be a regular file, or a bundle that resolves to one.
Symlinks are followed only inside the selected framework. The reader
accepts per-call `max_file_bytes` (CLI `--max-file-bytes`, default 1 GiB /
`1073741824` bytes, range `1..4294967296` bytes), `max_sentinels_per_slice`
(CLI `--max-sentinels-per-slice`, default `32`, range `1..4096`), and
`max_fuses` (CLI `--max-fuses`, default `65536`, range `1..262144`, across all
slices), and searches with 256 KiB windows. Exceeding a budget returns a
non-retryable `resource_constraint`. For a file within the 4 GiB ceiling,
`details.limit.required_value` gives the byte budget needed on the next call.
Above that ceiling, `details.refusal.kind` is `fixed_ceiling` and there is no
`details.limit`. Select a smaller file. Both cases report the measured size
in `details.reported_limits.observed_file_bytes` when it is a safe integer.
The count parameters `max_sentinels_per_slice` and `max_fuses` stop at the
first excess and omit `required_value`. Omitted budget defaults stay omitted from
`evidence.parameters`. The limitations text reports the effective byte,
sentinel, and decoded-fuse caps for the call. A real nine-fuse, one-slice
result is about 1,200 CLI tokens; a two-slice result is about 1,300 tokens.
Exact size varies with path lengths and limitations. This inspection creates no
temporary files and does not modify the selected bytes.
