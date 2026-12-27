# Release exposure

`audit_release_exposure` / `audit-release-exposure` reads one shipped artifact and reports what static analysis of that artifact recovers. The input is a macOS `.app` bundle, an install directory, or any single selected file, such as an ASAR, an executable, or another package. Each reported check has a stable id, a status, the observation behind that status, and fixed remediation text. A check that cannot apply to the artifact's detected formats is omitted from `checks` and named in `coverage.inapplicable_checks`.

The report does not establish that an application is secure. A check that could not be completed is `unknown` or `not_assessed`, and those counts stay beside the findings. There is no pass verdict and no letter grade.

```bash
rea audit-release-exposure /Applications/Example.app --json
rea audit-release-exposure ./dist/MyApp.app --fail-on high --json
```

Without `--fail-on`, the exit status reflects only whether the audit finished. With `--fail-on high`, `--fail-on medium`, or `--fail-on low`, a completed audit exits `3` when an `exposed` check meets that severity. `high` matches high. `medium` matches high and medium. `low` matches high, medium, and low. `unknown` and `not_assessed` do not change the exit status. A tool failure is still exit `1`.

The CLI resolves a relative path against the caller's working directory. MCP requires an absolute filesystem path and returns the same report. MCP has no exit status.

```json
{
  "name": "audit_release_exposure",
  "arguments": { "path": "/Applications/Example.app" }
}
```

## What is read

The audit composes existing readers. It does not reread Electron fuse bytes itself, and it does not rewrite the artifact.

| Check                           | Exposed when                                                                   | Severity |
| ------------------------------- | ------------------------------------------------------------------------------ | -------- |
| `javascript.source_map_sources` | A shipped source map embeds nonempty text for a declared source                | high     |
| `javascript.source_maps`        | A fully parsed source map has no embedded source text                          | medium   |
| `electron.run_as_node`          | The fuse implication is honored                                                | high     |
| `electron.asar_integrity`       | Embedded ASAR integrity is not enforced                                        | medium   |
| `electron.only_load_from_asar`  | Loading is not restricted to `app.asar`                                        | medium   |
| `electron.node_cli_inspect`     | Node CLI inspect arguments are honored                                         | medium   |
| `packaging.extractable_payload` | A Bun, Deno, Node SEA, PyInstaller, .NET bundle, or ASAR has a readable member | low      |
| `native.debug_companions`       | A `.pdb`, `.dSYM`, `.debug`, or linker `.map` ships beside the release         | medium   |
| `native.pdb_path`               | A PE CodeView record names a PDB path                                          | low      |
| `go.build_paths`                | Go build info or its build flags contain file paths                            | low      |
| `rust.dependency_metadata`      | cargo-auditable metadata is present                                            | low      |
| `text.credential_markers`       | A text member contains a provider-prefixed marker                              | high     |
| `native.hardening`              | Not assessed in this audit                                                     |          |
| `macho.hardened_runtime`        | Not assessed in this audit                                                     |          |
| `android.manifest`              | Not assessed in this audit                                                     |          |

For the two JavaScript checks, read `observation.counts`. A map with one
source and `"sourcesContent":[""]` counts toward `without_sources`, as does
a map with only a null entry. Text past the end of the `sources` array does
not count as embedded. If the only map ends at the anti-XSSI prefix `)]}'`,
it counts toward `unparsed` and both checks remain `unknown`.

`native.pdb_path` retains undecodable CodeView paths as hex in
`observation.pdb_path_bytes` with the containing image path and an explicit
unknown encoding. The check can observe the reference even when its text is
unavailable. CodeView path reads stop at the first 4 KiB of each record.
A record with an empty path, as `lld-link /build-id` writes without a PDB,
names no path and does not make the check `unknown`.
When a CodeView record has no file pointer, its RVA must resolve to
file-backed content in the declared PE image. Raw section alignment
padding does not supply an RVA mapping.

`go.build_paths` reads a flag's arguments by the rules of the tool that takes them. A linker `-X` value is an application string, so a relative one is not a path. A rooted one cannot be told from a file path, so it is reported: `-X main.route=/api/v1` is sampled like `-X main.root=/srv/build`, because dropping both would miss the second.

`text.credential_markers` matches provider-prefixed forms such as a PEM private-key header and documented vendor token prefixes. The report contains the rule id and location only. Matched bytes, previews, lengths, and hashes of matched bytes are omitted.

`native.hardening`, `macho.hardened_runtime`, and `android.manifest` are `not_assessed` where they can apply. Their next probes are `inspect_binary_hardening`, `inspect_signature`, and `inspect_android_package`.

## Checks that cannot apply

The report omits a check that cannot apply to the formats the audit detected, and lists its id under `coverage.inapplicable_checks` in table order. `checks` and `coverage.inapplicable_checks` together always name every check in the table above, once each. A check stays in `checks` whenever a member it could apply to may have gone unread, such as a native image past the sample, a native image stored inside a package that was not read, or an incomplete inventory. A fully read package with no native member does not keep the native checks.

| Check                                        | Omitted when                                                                                                         |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `javascript.*`                               | The selection is a native executable with no embedded package and complete coverage                                  |
| `electron.*`                                 | The fuse readers ruled Electron out: no Electron Framework in an app bundle, or no fuse sentinel in any native image |
| `native.pdb_path`                            | No PE image was examined                                                                                             |
| `go.build_paths`, `rust.dependency_metadata` | Every native image read was unsupported by the Go or Rust reader, or there was none                                  |
| `text.credential_markers`                    | No text member was found                                                                                             |
| `native.hardening`                           | No native image was found                                                                                            |
| `macho.hardened_runtime`                     | No Mach-O image was found                                                                                            |
| `android.manifest`                           | The selection is an app bundle, an ASAR, or a native executable                                                      |

On a single Windows PE, for example, the Electron, JavaScript, Mach-O, and Android checks are omitted, and `native.hardening` keeps its `inspect_binary_hardening` probe.

Source map text is counted and then dropped. A selected file is read through the stable artifact reader. Text and source-map members stay inside the allowances listed under `coverage.allowances`, and each kind has its own allowance, so binary members cannot use up the read that a later source map needs. Native images on disk are registered from inventory classification and are not limited to those allowances. Other files and package members are identified from a bounded header. The bytes a package member's text or map read returns decide before its name does, so a PE called `payload.js.map` is read as a PE. A header with no NUL byte, or one that starts with a UTF-16 byte order mark, is scanned as text, so names such as `.env.production`, `server.key`, and `credentials` do not depend on an extension list. UTF-16 without a byte order mark has NUL bytes and is not recognized this way. A member already known to be text, such as a script, is also scanned when it is UTF-8 holding a stray NUL. One whose header is at least an eighth NUL bytes is taken to be wide text. It is not decoded and is counted as skipped, as is UTF-32. A binary plist is decoded, so its strings, dictionary keys and data are scanned in whichever encoding each object uses. One that cannot be decoded still has its bytes scanned and is counted as skipped. A file whose header could not be read leaves `text.credential_markers` undecided. A packaged ELF, Mach-O, or PE image is read in full and written to a temporary copy, removed afterward, so it can be probed for an embedded package. All packaged images share one `max_file_bytes` allowance, a per-call budget of 256 MiB by default with no fixed ceiling below the safe-integer range; reads are held in memory. A selected file larger than it is refused with `details.limit` naming `max_file_bytes` and its range. An image that does not fit, or whose bytes cannot be read, is not probed and leaves member coverage `unknown`. A packaged PE is also read for its debug records. An SVG file is read for its scripts as an HTML file is. A script that an HTML file loads, or a Node SEA main script, is examined as a script whatever it is called, so a name such as `boot.map` does not make it a map, and an HTML file loaded this way is still examined as HTML. Its bytes still decide over that role: a `.map` or loaded script whose text parses as a source map, a JSON object with `version` and `mappings`, `sources`, or `sections`, is read as a source map, so `<script src="main.map">` pointing at a map with `sourcesContent` still reports `javascript.source_map_sources` exposed. One read before that HTML file, one that is not found, one at a location the audit cannot place, or one past the 1 MiB of resolved script paths the audit keeps (`MAX_RELEASE_EXPOSURE_SCRIPT_TARGET_BYTES`) leaves `javascript.source_map_sources` undecided. A `.map` read before the HTML file that loads it is not reported as a linker map. Skipped members are listed under `coverage.omitted`. The report keeps the first eight scan limitations; a `limitations` entry under `coverage.omitted` counts the reports past them, including repeats. When the selection is a file, the parent directory is listed up to a fixed entry allowance for sibling `.pdb`, `.dSYM`, `.debug`, and linker `.map` debug companions. A sibling source map that the selected file declares, such as `app.js.map`, or a sibling script that a selected HTML file loads, such as `app.js`, is not read as part of the artifact, so it leaves `javascript.source_map_sources` undecided.

Inline JavaScript maps use the data URL body. The audit ignores the URL
fragment and accepts omitted padding and ASCII whitespace in base64. Invalid
base64 counts as unparsed and leaves that map's source exposure unknown.

Inventory stops at 65,536 entries or 2 GiB of hashed bytes, and member coverage then stays `unknown`. A packed ASAR member is read from the captured archive, whose digest must match inventory. An unpacked member is read from its `.unpacked` companion, so its full bytes must also match the digest inventory recorded for that member, and a companion replaced after inventory fails the audit as a changed artifact. That digest check stays inside the read allowance: a companion larger than the allowance is read only up to the allowance, is not hashed to its end, and is treated as over its allowance without a digest verification. A declared integrity value that disagrees with the bytes does not stop the audit, because signing an unpacked native module after packaging is routine. The contradiction is recorded in the limitations and the audit continues.

A member of a package that inventory did not expand is reported as the host file path followed by the member path, for example `/dist/app.dll/notes.txt`. Inventory-expanded members keep their path relative to the selection.

A package member skipped by a read allowance still counts as readable for `packaging.extractable_payload`, because the format stores it unencrypted. An encrypted member or one that failed to read counts as unreadable. A member that failed to read, such as a compressed `payload.json` whose stream does not inflate, also leaves member coverage `unknown` unless its package states what it is, because its name does not rule out a nested image or package.

Node and `nodejs` shebang scripts are examined for source-map directives even without a JavaScript extension. For `env` launchers, options and their operands are consumed before the command, including grouped short options such as `-iu NODE_OPTIONS` and GNU `env`'s `-a`/`--argv0` operand. The first environment assignment ends option parsing; a later dash-prefixed word is the command. An interpreter whose name depends on an unresolved `env -S` variable leaves source-map coverage unknown.

A map read counts against the source-map allowance when it starts, so an oversized or unreadable `.map` uses a read as a parsed one does. A sibling `.map` beside a selected file spends the same allowance, after the selected artifact has been read, and past it only the bounded header is read. A sibling whose header can begin a JSON object is then counted as skipped. A sibling `.map` that a selected HTML file loads as a script, or whose header is an ELF, Mach-O, or PE image, is not a linker map. A `.map` too large to parse is a linker map when its header cannot begin a JSON object. A larger `.map` that begins as JSON, or that has a JavaScript name such as `app.js.map`, is counted as skipped. `native.debug_companions` identifies a companion from its name or from a `.map` body that is not a source map, so its `exposed` result has `inferred` confidence. A symlink with a companion name counts by that name, and its target is not read. A symlink named as a source map, script, HTML, SVG, or CSS file is counted as skipped, whatever it points at, because links are not followed and that name is all the audit knows of what it would load. The target can still be scanned as a member under its own name, where a name such as `payload` is not read for map directives.

## Identify which check counted a generic map

An unparsed `.map` does not automatically count as a linker map. For
example, run `rea audit-release-exposure ./dist --fail-on medium --json`
on a directory containing only `bundle.map`. Keep the filename fixed and
compare the results for three different contents.

| Contents of `bundle.map`                         | `javascript.source_maps` | `native.debug_companions` | Exit |
| ------------------------------------------------ | ------------------------ | ------------------------- | ---- |
| Version 3 source map with one source and no text | `exposed`                | `not_observed`            | 3    |
| Version 3 index map with an external section URL | `unknown`                | `not_observed`            | 0    |
| Linker output starting with `Archive member`     | `not_observed`           | `exposed`                 | 3    |

The external section leaves `observation.counts.unparsed` at 1 for the
source map check. Inspect that count even on exit 0. On exit 3, use the
exposed check's ID to decide whether to investigate JavaScript packaging
or native debug files.

## Status

`exposed` means the check's condition was observed. `not_observed` means that condition was absent in a completed scan. A check that does not apply to this artifact, for example Electron fuses on an app bundle with no Electron Framework, or on a directory whose native images were all read and hold no fuse sentinel, is omitted as described under [checks that cannot apply](#checks-that-cannot-apply). `unknown` means the check could not be decided, including a directory with no `resources/app.asar` or `resources/app` layout where those reads are missing or incomplete, safe fuses from an incomplete inventory, an unopened packaged native image, or a dropped image when the sample did not read an executable named as the Electron host or every executable that could be it, a missing fuse sentinel on an Electron target, a universal binary with a slice that has no sentinel or an undecided fuse, a file that changed after inventory, Electron fuses on a selected ASAR (which does not include the executable that holds them), a PE inside a package that was too large to read, Go or Rust metadata on a native image stored inside a package, and Go or Rust metadata that was not present. Absence of that metadata is not proof the binary is something else. `not_assessed` means this audit did not run the check.

`summary.no_exposure_observed_in_assessed_checks` is `false` when any check is `exposed`, `true` when at least one check is `not_observed` and none is `exposed`, and `null` when no check was assessed. Treat `null` as unknown, not as absence of exposure. The report schema refuses a summary that reports `true` without an assessed check, including one saved by an earlier REA version.

Cancellation during a Go, Rust, fuse, or desktop read returns a typed cancellation error. Its partial observation holds the report with completed facts, and checks whose readers did not run are `unknown`. Cancellation during the member scan returns the same typed cancellation error. Its partial observation holds the members examined before the cancellation, with member coverage `unknown` and a limitation saying the scan was cancelled. Cancellation before the scan can be assembled, such as during inventory, returns no partial report. If a reader still owns a resource that could not be closed, the workflow returns `cleanup_incomplete` with that owner and any partial report it could assemble. See [lifecycle completion](development/tool-design.md#own-the-lifecycle).

Severity is `null` unless the status is `exposed`.
