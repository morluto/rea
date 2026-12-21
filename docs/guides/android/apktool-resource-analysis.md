# Apktool resource decoding

REA decodes Android resource tables and the binary manifest through the
caller's Apktool launcher. Supply Apktool and Java before using the decoder.
For DEX or Java/Kotlin analysis, see [Static Android APK analysis](android-analysis.md).

## Supply tools

Use Apktool 2.7.0 or newer (verified with 2.7.0 and 3.0.3 on Linux) and a Java runtime the
launcher can find. Select the launcher through the environment:

```sh
# Optional: absolute path to the apktool launcher (upstream wrapper or a
# java -jar script); without it, apktool resolves from PATH.
export REA_APKTOOL_COMMAND=/absolute/path/apktool
```

Readiness is `rea inspect-apktool-client`: it runs `apktool --version` and
reports the resolved launcher, its selection source, and its version. A
missing launcher reports `capability_unavailable` with the
`REA_APKTOOL_COMMAND` remediation rather than attempting an installation.
`binary_session` uses the same host probe for tool availability; it does not
validate a particular APK or guarantee that the selected input can be decoded.

Client inspection and decode results disclose the following reported-version
advisory windows without refusing otherwise compatible launchers:

| Advisory                                                                                              | Reported version window                          | Host scope |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ---------- |
| [CVE-2024-21633](https://github.com/iBotPeaches/Apktool/security/advisories/GHSA-2hqv-2xv4-5h5w)      | Before 2.9.2                                     | All        |
| [GHSA-vgwr-4w3p-xmjv](https://github.com/iBotPeaches/Apktool/security/advisories/GHSA-vgwr-4w3p-xmjv) | Before 2.9.3                                     | Windows    |
| [CVE-2026-39973](https://github.com/iBotPeaches/Apktool/security/advisories/GHSA-m8mh-x359-vm8m)      | 3.0.0 release line through versions before 3.0.2 | All        |

The 2026 advisory names 3.0.1 and its 3.0.2 fix. Inclusion of 3.0.0 is
source-derived: [tagged 3.0.0](https://github.com/iBotPeaches/Apktool/blob/f770b39e425af4fa6ac4ca1e9ea6c4824339c6d3/brut.apktool/apktool-lib/src/main/java/brut/androlib/res/table/ResTypeSpec.java)
passes type names through unchanged; the [3.0.2 patch](https://github.com/iBotPeaches/Apktool/commit/65dd8480dfcb63068562ffaa527f71bb0a9f772c)
validates those names at their owner before they reach the output-path producer.
Prereleases before the fixed release are conservatively disclosed; the exact
`-dirty` downstream marker is compared as a release while preserving its spelling.
This is version guidance, not verification of a particular prerelease or decoder.

A launcher version does not prove the decoder's contents, execution platform,
downstream backports, or overall safety. Windows applicability uses the selected
local host; an opaque wrapper may run another engine. A missing warning means
only that none of these version/host windows matched. Verify the selected
decoder's patches before decoding untrusted APKs; the compatibility floor above
is not a security recommendation. REA does not fetch advisories at runtime.

On Windows, a `.bat` or `.cmd` launcher (such as Chocolatey's `apktool.bat`)
runs through an explicit `cmd.exe /d /s /c` call. That call has no AutoRun,
no delayed expansion, and quotes every argument. A launcher path that
contains a quote, a line break, or a percent expansion is not passed to
`cmd.exe`. Inspection reports `not_configured`. Decoding reports
`configuration_invalid`. A percent span that appears only after the quoted
tokens are joined is refused the same way. Quoted `&`, `^`, and `!` are
passed through. If REA's temporary decode paths contain a quote, a line
break, or a percent expansion, decoding through a batch launcher reports
`configuration_invalid`.

## Answer an analyst question

```sh
rea inspect-apktool-client
rea decode-android-resources /targets/Example.apk
rea decode-android-resources /targets/Example.apk --locale de
rea decode-android-resources /targets/Example.apk --locales de --locales pt-BR
rea decode-android-resources /targets/Example.apk --locales de --locales pt-BR --string-tables-only
rea decode-android-resources /targets/Example.apk --no-strings
rea decode-android-resources /targets/Example.apk --include-resource-ids --no-strings --detail complete
rea decode-android-resources /targets/Example.apk --decode-timeout-ms 900000
rea decode-android-resources /targets/Example.apk --string-offset 2000 --string-limit 100 --string-tables-only
rea decode-android-resources /targets/Example.apk --max-string-table-bytes 16777216 --max-total-string-table-bytes 67108864
```

Equivalent MCP methods are `inspect_apktool_client` and
`decode_android_resources`. The decode request takes `path`, an optional
primary `locale` (project `res/values-<locale>/strings.xml` instead of the default
table), `locales` (repeatable array of additional localized string tables to project
from the same single decode pass), and `include_strings` (default true). Regional locales such as `pt-BR`
select Android's `values-pt-rBR`. A three-digit region such as `es-419`
selects `values-b+es+419`; `es-r419` is rejected because Android's legacy
`-r` form requires a two-letter region. Android qualifiers such as `pt-rBR`
and `b+zh+Hans+CN` may also be supplied directly.

Set `string_tables_only: true` (CLI `--string-tables-only`) to return string
entries only inside `string_tables`, including when selecting a single table.
The top-level `strings` array is then empty by request; it does not establish
that the primary table is empty. Table status, counts and coverage still describe
the examined source. This avoids repeating primary entries in multi-locale
responses and charges the aggregate output budget for one copy per table.
Omitting the option preserves existing responses. `include_strings: false`
still suppresses all string projection, including in this mode.

Use `string_offset` and `string_limit` (CLI `--string-offset` and
`--string-limit`) to select a page of valid parsed entries from each requested
table, in source order. Defaults are offset 0 and limit 2000. Explicit page or
budget controls include `string_tables` even for a single primary table; its
`page` gives the requested offset and limit, returned count, and `next_offset`.
Retry that offset with the same locale and confirm `target.sha256` matches.
Each call decodes a fresh owned snapshot; it does not retain a workspace or
promise identity across changed APKs. A null continuation means the page reaches
the end, while table coverage remains partial if earlier entries were omitted.
An offset at or beyond the end returns an empty, present table with known counts.
If the continuation equals the requested offset, no output entry fit: increase
`max_total_strings` or use `string_tables_only` before retrying.

`max_total_strings` (CLI `--max-total-strings`, default 10000) bounds returned
string copies across all tables. Raise it, request fewer locales, or use
`string_tables_only` when aggregate output is exhausted. The legacy
multi-table shape charges both copies of primary strings. `max_string_table_bytes`
(CLI `--max-string-table-bytes`, default 8388608) bounds one XML source read;
`max_total_string_table_bytes` (CLI `--max-total-string-table-bytes`, default 33554432) bounds XML reads across distinct physical tables. Locale aliases
share the physical read and parsed page. Raise the relevant read budget to
retry an oversized table; a larger string limit or timeout does not raise it.
These controls take nonnegative safe-integer offsets and positive safe-integer
budgets, apply on the next decode, and require no REA restart. Process memory
and response transport capacity still apply.

Set `include_resource_ids: true` (CLI `--include-resource-ids`) to read
Apktool's decoded `res/values/public.xml`. The `resource_ids.entries` array
reports the declared type, name, and hexadecimal ID in source order. It
describes Apktool's decoded declarations without inferring Android resource
selection or visibility. The APK digest identifies the decoded input.

If a `resource_ids` view fails with `invalid_request` on `view.facet` and
says the decode did not read resource IDs, decode again with
`--include-resource-ids`. Neither selecting that view nor setting
`--max-resource-id-table-bytes` enables the read.

If the view succeeds with `coverage.status: "empty"` and `items: []`,
check the table before concluding that Apktool emitted no declarations.

- A valid `public.xml` with no declarations reports `table.status: "present"`,
  `table.coverage: "complete"` and `table.unparsed_count: 0`.
- An absent `public.xml` reports `table.status: "missing"`,
  `table.coverage: "unknown"` and `table.unparsed_count: null`.
  The zero row count tells you nothing about IDs in the APK.

The result also distinguishes malformed XML from a file that exceeds
the source byte budget (512 KiB by default). For a truncated table, raise
`max_resource_id_table_bytes` (CLI `--max-resource-id-table-bytes`) and
check that the retry returns the same APK digest. Unrecognized declarations
leave the table partial and increment `unparsed_count`. Pass `detail: "complete"`
to return the rows inline where the transport allows it. A compact summary
keeps the table status, coverage, and counts. The rows stay in the retained
Evidence. Page them with `{"kind":"android-resources","facet":"resource_ids"}`
and follow `coverage.next_offset` against the same parent Evidence. Page
coverage describes the returned rows. The table's own coverage describes
the decoded source.

### Delivery and views

A decode carries the full manifest text and every returned string, so it grows
with the app. On VLC 3.7.2 the default MCP result was 180,996 bytes: 1,531
strings and 69,295 code units of manifest text. `decode_android_resources` is
an [agent-budget operation](../../reference/limits-and-recovery.md#agent-result-budget).
An MCP call that omits `detail` returns the decode inline when its Evidence fits
the agent result budget. Otherwise the decode is retained, and the call returns
a summary with metadata, locales, the decoded file count, each selected table's
counts and page, and the manifest length. If that summary exceeds the budget or
cannot be retained, MCP returns `resource_constraint`; follow
`details.reported_limits.agent_budget.next` to page the retained decode.
Sessions without retention return complete Evidence within the transport limit.
`detail: "complete"` returns everything inline within that limit.

With `detail: "summary"`, `view` returns one page instead of the summary, and
`inspect_analysis_view` reads later pages of the retained decode:

- `{"kind":"android-resources","facet":"strings"}` lists `{locale, name, value}`
  rows across the decoded tables. `locales` selects tables (`null` is the
  default table), and `names` and `name_prefixes` match exactly.
  `coverage.total` counts matches in the retained rows only. For example, a
  prefix count over the first 2,000 decoded entries excludes matches later
  in the source table.
- `{"kind":"android-resources","facet":"manifest"}` pages the manifest text by
  `offset` and `limit` in UTF-16 code units.
- `{"kind":"android-resources","facet":"resource_ids"}` pages the recognized
  declarations from `public.xml`. The page size is the length of `items`.
  `table.returned_count` counts all retained declarations across pages.

For example, suppose `public.xml` lists `color/accent`, a declaration missing
its ID, and `string/title` in that order. Read one ID at a time, even when
string decoding is disabled.

```sh
rea decode-android-resources ./sample.apk --include-resource-ids --no-strings \
  --detail summary --evidence_output ids.json \
  --view '{"kind":"android-resources","facet":"resource_ids","limit":1}' --json
rea inspect-analysis-view '{"source":{"kind":"evidence-file","path":"ids.json"},"view":{"kind":"android-resources","facet":"resource_ids","offset":1,"limit":1}}' --json
```

The first page returns `accent` and `coverage.next_offset: 1`. The next
returns `title` and a null continuation. Both pages report
`table.returned_count: 2`, `table.unparsed_count: 1` and
`table.coverage: "partial"`. Paging again cannot recover the missing ID.

To continue a strings view, keep the filters and set `view.offset` to
`coverage.next_offset`. It counts matching rows across the selected tables.
A page can hit its byte budget before reaching `view.limit`. A null continuation
ends the retained matches even if a source table still has more entries.

To read those entries, pass that table's `page.next_offset` as `string_offset`
on a new decode and check the APK digest. Start the new view at offset 0.
If the original decode omitted a locale or disabled strings, decode again
with that locale and `include_strings: true`.

On the CLI, `--detail summary` and `--view` require `--evidence_output`.

## Interpret the result

- **An owned APK snapshot is digested and decoded.** `target.sha256` and
  `target.bytes` bind the observation to the exact APK that was decoded.
  The Evidence subject carries the same snapshot digest and caller-selected
  path, including when the original file changes during decoding.
  A change during snapshot acquisition reports retryable `artifact_changed`;
  wait for a stable input before retrying. Host read permission failures report
  `access_denied`, while a missing or non-regular selected path reports
  `invalid_request` with the rejected `path` field.
- **Metadata comes from apktool.yml as apktool printed it.** Version codes
  keep their own spelling (`'7'` versus `7`). The `package_name` field
  follows the [decoded manifest rules](android-analysis.md#manifest-component-projection)
  and preserves the decoded attribute value. If a complete decoded manifest has
  no package attribute, REA uses the name recorded in tagged Apktool 2 metadata
  (current name, then original name) or Apktool 3 resource metadata when present.
  An explicitly empty package attribute or a missing or truncated manifest
  leaves the package name unknown.
  The `version: 2.9.0`-or-later header that Apktool 2.9+ and 3 emit selects
  their single-line string dialect: literal hashes, single quotes, empty
  strings, and the text `null` stay part of the value; producer backslashes
  and Unicode escapes decode once. Apktool 2.9 through 2.11 write `null` for
  a missing version name or code, so a bare `null` under `versionInfo` from
  those versions is reported as absent. Older/tagged documents retain YAML
  scalar semantics; double-quoted values also retain YAML string semantics.
  This distinction follows the released
  [2.9.0 metadata writer](https://github.com/iBotPeaches/Apktool/blob/b64e257c9b689eb9630ad0241f2fe4f4a749955b/brut.apktool/apktool-lib/src/main/java/brut/androlib/apk/VersionInfo.java#L38-L42),
  [3.0.3 metadata writer](https://github.com/iBotPeaches/Apktool/blob/18b5e99cb56ff9451e8aa55b065dcf5bbd616975/brut.apktool/apktool-lib/src/main/java/brut/androlib/meta/VersionInfo.java#L49-L55)
  and [string escape owner](https://github.com/iBotPeaches/Apktool/blob/18b5e99cb56ff9451e8aa55b065dcf5bbd616975/brut.j.yaml/src/main/java/brut/yaml/YamlStringEscapeUtils.java#L55-L116).
- **The manifest is the decoded text**, bounded at 512 KiB and reported as
  truncated when larger.
- **Strings are projected verbatim.** The root must be `<resources>` in no
  namespace. Only its direct `<string>` children in no namespace contribute
  entries. Escaped entities stay escaped, and
  entries containing nested markup (`<b>`, `<xliff:g>`) are counted as
  unparsed rather than flattened — the limitation names the examined count.
  Malformed XML and a wrong document root are whole-document projection
  failures: the result is partial, the failure reason is disclosed, and entry
  counts remain unknown. They are not counted as one unsupported string.
  The default page returns up to 2000 entries with partial coverage when more
  exist; its limitation names the next `string_offset`. `locales` lists observed regular `strings.xml` tables whose exact
  `values-<locale>` directory is selectable by the request's locale grammar.
  Locale suffixes allow up to 23 ASCII characters, derived from Apktool's
  language, script, region, and variant fields; for example,
  `b+sr+Latn+RS+REVISED` selects that exact table.
  Other table directories, including combined qualifiers such as
  `values-en-rUS-v21` and `values-mcc310-fr`, are named in limitations with
  their source spelling. They are not advertised as selectable locales;
  REA does not infer Android's runtime resource matching. Non-regular
  strings-table paths are disclosed with partial coverage. Discovery uses
  the same bounded traversal as the file count; filesystem failures remain
  failures rather than being interpreted as missing tables.
  When multiple tables are requested with `locales`, `string_tables` records
  each projected table with its locale, status (`present`, `missing`,
  `oversized`, `malformed`, or `skipped`), entry counts, and coverage,
  with default aggregate budgets of 10,000 strings and 32 MiB XML. When `locales`
  is omitted, `string_tables_only` is not true and no string page or budget
  control is selected, legacy single-table payloads are preserved without adding
  `string_tables`.
- **Smali is skipped by design** (`apktool d --no-src`): Java-source
  recovery belongs to the JADX family. Resource smali edits and rebuild are
  a follow-up lane with mutation authority.
- **Workspaces are owned and short-lived.** Decoding happens in a
  provider-owned temporary directory that is removed before the result is
  returned. The APK snapshot and framework cache both live inside this directory.
  If removal fails, the result names the residual path and the provider retains
  ownership for a cleanup retry on close, including failed decodes.

## Resource and lifecycle limits

- The decode wall clock is `decode_timeout_ms` (CLI `--decode-timeout-ms`).
  Omitted means 600000 ms. The integer range is 1 to 2147483647. A change
  applies on the next decode. It does not raise the output capture budget. A
  stopped decode reports `provider_timeout` and names the effective
  milliseconds.
- Apktool's retained stdout and stderr are bounded by
  `producer_limits.output_bytes` (CLI `--producer-limits` as JSON text),
  default 4194304 bytes (4 MiB), at most the JavaScript string limit. An
  omitted field follows the shared
  [`producer.output_bytes`](../../reference/limits-and-recovery.md#session-default-for-producer-output)
  session setting (per-call value, runtime setting, launch seed, then the
  4 MiB default), clamped to that maximum. An exceeded budget reports
  `resource_constraint` with `details.limit` naming
  `producer_limits.output_bytes` and its effective value; when the value comes
  from the runtime override or launch seed, the limit identifies the
  `producer.output_bytes` setting and its `source`. Raise it on the next
  decode. It does not raise `decode_timeout_ms` or the version probe.
- The version probe waits 20000 ms and retains 65536 bytes. This release has
  no runtime override for that probe. `decode_timeout_ms` does not raise it.
- Manifest reads are bounded to 512 KiB before decoding UTF-8. Strings XML
  reads default to 8 MiB per table; larger documents are skipped with partial
  coverage and an explicit read-budget recovery, rather than reported as missing.
- Decoded workspace enumeration stops after 100,000 entries, including
  directories and special entries. Only regular files increment
  `decoded_file_count`, so it can stay below 100,000 when the cap is hit; the
  limitation says the count and `locales` may be partial.
- An ordinary nonzero decode exit surfaces as `unsupported_target` naming
  the caller-selected APK, with Apktool's diagnostic and captured output.
  Launcher startup, ownership preparation, signal termination and incomplete
  output collection remain provider failures; they do not establish that the
  selected APK is unsupported.
- When Apktool's JVM reports `java.lang.OutOfMemoryError`, the decode surfaces
  as `resource_constraint` for memory, or for capacity when it could not
  create a native thread. This holds even if the stack trace overflows the
  capture budget, because REA watches for the report while output streams.
  REA does not set Apktool's heap; raise the launcher JVM's `-Xmx` or decode a
  smaller APK.

## Real verification

`npm run verify:apktool -- --apk PATH` exercises both operations against a
real launcher. Record: apktool 2.7.0-dirty (Debian packaging) on Linux with
OpenJDK 25 against a signed aapt2-built probe APK carrying two resource
locales — launcher version, on-disk digest agreement, apktool.yml metadata
(1.2.3, SDK 24–34), manifest package agreement, default and `de` string
tables projected. Parser goldens in the test suite come from the same
decode. See `docs/development/testing.md` for the lane summary.

Multi-locale and table-only projection were also verified through real CLI and
stdio MCP workflows on Linux with Apktool 3.0.3/JDK 21 against NewPipe 0.29.1,
ApiDemos 6.0.18 and Appium Settings 8.2.1. Independent XML projection checks,
exact facts/Evidence parity and bounded task costs are recorded in the
[shared-decode and table-only checkpoint](https://github.com/morluto/rea/blob/42e1a17d6e6c0487f17be0bae248553c4caba7f7/experiments/analysis-efficiency/apktool-string-tables.md).
This qualifies selected resource facts, not application execution or independent
binary resource-decoder completeness.

If the selected APK changes while its private snapshot is copied, acquisition
returns `artifact_changed`; request-schema correction cannot recover a stable
snapshot. Launcher spawn permission denial is distinct from a missing launcher,
and configuration diagnostics retain the selected command and system error.
