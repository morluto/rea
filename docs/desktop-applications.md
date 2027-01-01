# Desktop installation directories

Use `inspect_desktop_application` when an installation directory is the target
and its runtime is unknown. It reads directory entries, selected headers and
bounded metadata, then reports runtime candidates, supporting files, component
path markers and concrete follow-up operations. No native provider or active
binary session is needed. It does not run the application, extract archives,
follow child symlinks, contact services or change target files.

## MCP

```json
{ "path": "/artifacts/MyApplication" }
```

Default `detail: "summary"` retains complete source Evidence in the session and
returns candidates with representative supporting paths, counts, coverage,
limitations and grouped next probes. `normalized_result.parent_evidence_id`
identifies the complete record. A server without Evidence retention refuses
summary delivery before reading the target; select `detail: "complete"` to
receive every retained fact inline.

Read exact files in one request:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "ev_<parent-sha256>"
  },
  "view": {
    "kind": "desktop-application",
    "collection": "files",
    "paths": ["Game_Data/Managed/Assembly-CSharp.dll", "GameAssembly.dll"],
    "fields": ["path", "read_status", "ranges", "facts", "issues"],
    "offset": 0,
    "limit": 16
  }
}
```

Collections are `files`, `omissions`, `candidates`, `components` and `next_probes`.
Files and omissions accept exact `paths` and batched `file_ids` / `omission_ids`.
Files also accept `has_issues: true` to select probe diagnostics directly, or
`false` to select rows without reported issues. This filter uses the retained
issue facts; it does not re-read targets or infer that uninspected files are healthy.
When both are supplied, all filters apply; an empty selection returns no rows.
Omission records retain the observed path, kind and stable `omission_id`; their
payloads are not read, and other special-entry metadata remains unavailable.
`candidates` accepts exact `families`.
Omitted selectors match all retained rows; an empty selector matches none.
Every collection supports `fields`, `offset` and `limit`; its stable row ID is
always included. Selection changes delivery, not source inspection. Pages keep
source coverage and parent Evidence links. Page exhaustion does not establish
absence in a partial source. Complete Evidence remains accessible through
`get_evidence_bundle` and Evidence bundle export.

The summary's `probe_issues` counts files with reported issues and their retained
issue entries. It previews at most two such files, including stable `file_id`,
read status and the first issue. Path/reason previews use at most 256 UTF-16 units
each without splitting surrogate pairs; `text_truncated` marks shortened text,
and `preview_truncated` marks additional files. These are display prefixes;
full caller paths and all reasons remain in Evidence. Counts describe retained
observations, while source coverage still identifies partial inspection.

Use `inspect_analysis_view` with `collection: "files", has_issues: true` and
`fields: ["path", "read_status", "issues"]` for exact reasons, with the usual
paging and parent links. It intersects with exact paths and batched file IDs.

An ASAR inventory probe first selects its exact path with `open_binary`; then
call `inspect_artifact` on that active target. Directory inspection itself does
not select or replace the session target. The JavaScript application workflow
accepts its own selected path directly: the ASAR, or the unpacked
`resources/app` folder.

For an unpacked Electron candidate, `resources/app/package.json` can
supply a path convention even when its contents are invalid JSON. Match
`basis_file_ids` to `files[].file_id`. A manifest with
`read_status: "not-selected"` can carry an
`electron-app-directory-convention` fact even with
`coverage.status: "complete-within-scan"`.

To check the manifest, follow the `analyze_javascript_application` probe
in `next_probes`. Its `path` points to the containing folder. In the
result's `normalized_result.graph.nodes`, find the `package` node for
`package.json` and inspect `observations[].properties`. Malformed JSON
produces `parse_status: "invalid"` and `main_status: "unavailable"`.
Do not interpret the accompanying `main: null` as an omitted entry point.

## CLI

The one-shot CLI returns complete Evidence inline when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget).
Larger results can return a summary with `delivery` metadata. Pass
`--detail complete` for the full result inline. To save the full Evidence in
a bundle and return a compact summary, run this command.

```bash
rea inspect-desktop-application /artifacts/MyApplication \
  --detail summary --evidence_output /reports/application.evidence.json --json
```

This returns `summary` Evidence and an `evidence_bundle` publication receipt.
Existing output files are never overwritten. Summary delivery requires
`--evidence_output`, checked before analysis. `inspect-evidence-bundle` selects
saved records; an exact saved record can also feed `inspect-analysis-view`.
`--detail complete` returns source Evidence inline and can optionally write the
same bundle. Export writes only the caller-selected output file.

## Facts and uncertainty

| Family       | Evidence used                                                                                                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| .NET         | A PE optional header declares a nonempty CLI directory.                                                                                                                                                                                        |
| Unity Mono   | A PE file below `*_Data/Managed` or `Contents/Resources/Data/Managed` has an exact UnityEngine assembly reference in the probed metadata.                                                                                                      |
| Unity IL2CPP | A recognized IL2CPP metadata magic (with the raw version when complete) coexists with a conventionally named native `GameAssembly.dll`, `GameAssembly.so`, `GameAssembly.dylib` or `libil2cpp.so` image. Build correspondence remains unknown. |
| Godot        | A `GDPC` header at file start or a validated executable trailer offset.                                                                                                                                                                        |
| GameMaker    | A bounded `FORM` container starts with a `GEN8` chunk. The scan probes conventional `data.win`, `game.unx`, and `game.ios` data files for that header.                                                                                         |
| Unreal       | `Content/Paks` path conventions or an IoStore TOC signature; arbitrary `.pak` filenames are insufficient.                                                                                                                                      |
| Electron     | A `resources/app.asar` or `resources/default_app.asar` path convention, or an unpacked `resources/app/package.json`; archive validity is unverified.                                                                                           |
| Native       | Only when no family above applies: PE `.exe`, or ELF or Mach-O images without a library extension, at the shallowest depth any of them occupies. The UI stack comes from component markers; the code is unexamined.                            |

When the four-byte metadata magic is present but version bytes are incomplete,
the fact retains `raw_version: null`; it does not offer an IL2CPP metadata
inspection probe. A complete magic/version prefix with supported raw version
24, 27, 29, 31 or 39 offers an `inspect_il2cpp_metadata` follow-up at its
admitted file path, including when no native library was found. This probe does
not establish full metadata validity or correspondence to a native binary;
version 24 inspection still applies only to supported header layouts. See
[IL2CPP metadata](il2cpp-metadata.md).

The Unity Mono probe reads the mapped CLI header prefix and follows its metadata
directory to look for an `AssemblyRef` witness. A readable prefix and reference
can support this candidate while the rest of the declared CLI header extent
remains unverified. Use `inspect_managed_artifact` to check the complete CLI
header and managed metadata for that file.

In a managed directory with a Unity Mono witness, `Assembly-CSharp.dll` and
`Assembly-CSharp-firstpass.dll` get an `inspect_managed_members` probe listed
first; project-named asmdef assemblies keep only the ordinary managed probes.
The same probe is offered for those names in `Managed/` of a
`<Product>_BackUpThisFolder_ButDontShipItWithYourGame` folder (or when that
folder is the root); whether its IL matches the shipped IL2CPP code is unknown.
Point the scan at the game folder: a root that is the `<Product>_Data` or
`Managed` folder itself has no Mono witness path and gets no member probe.

Candidates are derived or inferred from these facts and do not prove loading or
execution. BepInEx, MelonLoader, Easy Anti-Cheat and BattlEye labels identify
path conventions only; runtime presence stays unknown. No bypass is provided.

Component markers also name native UI stacks and runtimes from the files a
release ships: Qt (`Qt5Core.dll`, `Qt6Core.dll`, `platforms/qwindows.dll`,
`qt.conf`), SDL (`SDL2.dll`, `SDL3.dll`), wxWidgets, GTK (`ui-framework`) and
the Microsoft Visual C++ runtime (`vcruntime140.dll`, `msvcp140.dll`;
`runtime-library`). They are file-name conventions with
`runtime_presence: "unknown"`.

The scan uses file paths to infer third-party services and update configuration.

| Category          | Service                        | Files                                                                                                    |
| ----------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `crash-reporting` | Sentry                         | `sentry.dll`, `libsentry.so`, `libsentry.dylib`, `Sentry.framework`                                      |
| `crash-reporting` | BugSplat                       | `BugSplat.dll`, `BugSplat64.dll`, `BugSplatRc.dll`, `BugSplatRc64.dll`, `BsSndRpt.exe`, `BsSndRpt64.exe` |
| `crash-reporting` | Firebase Crashlytics           | `FirebaseCrashlytics.framework`, `Crashlytics.framework`                                                 |
| `crash-reporting` | Bugsnag                        | `Bugsnag.dll`, `Bugsnag.framework`                                                                       |
| `crash-reporting` | App Center Crashes             | `Microsoft.AppCenter.Crashes.dll`, `AppCenterCrashes.framework`                                          |
| `analytics`       | App Center Analytics           | `Microsoft.AppCenter.Analytics.dll`, `AppCenterAnalytics.framework`                                      |
| `analytics`       | Firebase Analytics             | `FirebaseAnalytics.framework`                                                                            |
| `analytics`       | Mixpanel                       | `Mixpanel.framework`                                                                                     |
| `auto-update`     | Sparkle                        | `Sparkle.framework`                                                                                      |
| `auto-update`     | WinSparkle                     | `WinSparkle.dll`                                                                                         |
| `auto-update`     | electron-updater configuration | `resources/app-update.yml`, the feed configuration electron-builder adds during packaging                |

A shipped library does not show that the service is initialized, configured or
sending data, and a missing marker does not show that a service is absent:
statically linked or renamed code is not found. Crashpad and Squirrel.Mac are
not named, because Chromium and Electron ship them whether or not the
application reports crashes or updates itself. A native candidate's main executables get
`inspect_pe_imports` and `inspect_pe_resources` (resource-tree inventory) probes
(ELF and Mach-O get `inspect_binary_hardening` and `open_binary`). Headers are
read for host-marked executables, for `Contents/MacOS/` entries, for
extensionless files at the root, and for extensionless files in a root `bin/`
or `usr/bin/` directory, so Unix mains are found on a Windows host too. Each Godot pack carrier, including
an executable with a trailer pack, gets an `open_binary` probe that selects it
for `inspect_artifact`.

For a standalone Godot pack, the directory scan needs 20 bytes to read
`GDPC`, the pack version and all three engine version fields. A file cut
at 19 bytes can therefore yield no Godot candidate. At 20 bytes, a
version 2 prefix for Godot 4.2.0 yields a `godot-pck-header` fact and an
`open_binary` probe with `application` priority. That prefix still lacks
the pack directory. Running [`rea inspect-artifact demo.pck`](godot-pck.md)
on it reports `unsupported_target` with `details.failure_kind: "truncated"`.

For `.deps.json` manifests, `inspect_desktop_application` parses the manifest
in a bounded single-pass JSON scanner sharing the 32 MiB directory
representation budget (counting retained targets, library/section storage,
assets, diagnostics, and parser nesting stack frames beyond schema depth without
a separate fixed nesting cap) and records a `dotnet-deps-manifest` file fact
in `row.facts` with
`runtime_target` (the declared target string or `null`), `targets` (the
declared target frameworks/RIDs), and `assets` (`target`, `library`
`Name/Version` key, `asset_path`, `file_name`, and `asset_kind` of
`"runtime"`, `"native"`, or `"resource"` from `runtime`, `native`, `resources`,
and `runtimeTargets` sections). To look up a DLL, select the
`dotnet-deps-manifest` fact for the manifest and match the DLL name against
`assets[].file_name`. Filter by `assets[].target` if the manifest lists several
targets. Each match reports the asset path and library key as declared,
including keys for project assemblies.

REA reads the target name from either a string `runtimeTarget` or an
object's `runtimeTarget.name`. For example, `"runtimeTarget": "net6.0"`
and `"runtimeTarget": {"name": "net6.0"}` both yield `runtime_target`
of `"net6.0"`.

In `runtimeTargets`, .NET uses the file name `_._` to mark an empty
runtime or native asset group. REA omits these placeholders from `assets`.
For example, `runtime/win/native/_._` contributes no native file. A missing
or unknown `assetType` still produces a diagnostic.

## Probe ranking

Each probe has a `priority`. `application` probes come first. They read code the
release names as its own:

- a managed assembly whose stem matches a `<name>.runtimeconfig.json`,
  `<name>.deps.json` or `<name>.pdb` in the same directory;
- Unity script-assembly member probes;
- native main executables and Godot packs;
- the Electron application ASAR or unpacked `resources/app` folder, so managed
  or native helpers it bundles do not lead.

Three probes point at readers for content the scan recognises:

- `inspect_artifact` for a managed assembly whose CLI header declares a
  Resources directory, such as a WPF assembly with its `.g.resources`. Extract
  that set, then decode its `.baml` views with `inspect_baml`. Localized
  satellite assemblies (`*.resources.dll`) get no probe of either kind;
  `deferred_probes` counts them as one `satellite-resources` group.
- `recover_protobuf_descriptors` for each of the release's own assemblies when
  `Google.Protobuf.dll` ships with it.
- `inspect_uniffi_library` for a PE library that exports UniFFI scaffolding
  (`ffi_<namespace>_uniffi_contract_version` or `UNIFFI_META_*`). The scan
  reads the export names with the same reader as `inspect_native_exports`; it
  skips a library with more than 8,192 names, more than 256 KiB of export
  data, or a malformed export directory. The rationale names the namespace
  when the contract function is found.

An assembly the release names as its own keeps all of its probes even when its
name matches a runtime or satellite pattern.

`dependency` probes read the other managed assemblies. Runtime and framework
facades (`System.*`, `Microsoft.*`, `mscorlib`, `netstandard`, WPF assemblies,
`Mono.*`, `UnityEngine.*`) get no probe each. Instead, `deferred_probes` counts
them as one `runtime-facade` group with an example file, and the default summary
keeps that group. For example, a
self-contained OpenRA release lists 25 managed probes, led by `OpenRA.Game.dll`,
plus a deferred group of 167.

`file_id` includes the admitted root namespace, recorded path and available filesystem identity. The caller-selected root path and admitted canonical path/root identity are both retained; `local_path` identifies each observed file for follow-up operations. The selected root may be a symlink; child symlinks are not followed. Exact
metadata integers remain decimal strings. Read ranges have offsets, byte counts
and SHA-256 digests; typed facts expose CLI RVAs, metadata/pack versions and
assembly tokens. Directory and symlink identities unavailable from traversal
remain null.

The directory's `snapshot_sha256` commits to retained paths, omission kinds,
available metadata and range digests, composed through the admitted root,
entry and omission identities. Caller ceilings, coverage counters, diagnostic
wording and interpretation facts remain in Evidence, outside source identity.
The same observations under different generous limits share a snapshot digest;
Evidence IDs still preserve request parameters and reported coverage. Different
retained entries or read ranges change the source snapshot.
Omission records share the entry and representation budgets and can be fetched
independently through their view.
Evidence records the directory subject as unknown because the snapshot covers only the examined metadata and read ranges. These are sequential stable entry
observations, not an atomic directory snapshot. Unread bytes remain unknown.

## Resource bounds and reuse

Use `--max-entries` (`max_entries` on MCP) to examine 1 to 100,000 directory
entries, with 20,000 by default. Set `--max-probe-bytes` (`max_probe_bytes`)
to allow 4,096 to 67,108,864 bytes of total probe reads, with 8 MiB by default.

If `coverage.status` is `partial`, check `limitations` before interpreting an
empty candidate list. For example, with `--max-entries 1`, the `resources`
directory alone can exhaust the count before the scan reaches
`resources/app/package.json`. If traversal reached `max_entries`, rerun the
inspection with a higher entry limit. Paging retained files cannot reveal
unvisited paths.

A separate 32 MiB representation budget bounds retained rows, paths and
facts before growth. Each retained path
is charged at the larger of its UTF-16 heap size and its escaped JSON size, so
typical macOS bundle paths fit about 20,000 rows, and control-character paths
fewer. Limits and failed probes produce partial coverage. Traversal and reads
are serial. Each reader admits one inspection at a time; overlapping requests
receive a retryable capacity refusal without cancelling the admitted caller.

Unity reference decoding stops after a witness in each `Data/Managed` directory;
other assemblies' references remain unexamined, while their headers are still
checked. AssemblyRef facts decode names and tokens only; they do not decode or
hash unrelated key/culture/hash payloads or establish runtime binding. Pack contents, encrypted data, metadata/address correspondence and
section-embedded PCKs without a trailer are separate capabilities.

Filesystem results are not cached across calls. Retained views reuse validated
immutable metadata without rescanning files or retaining another inventory.
