# Tizen and webOS packages

Inspect a local Samsung Tizen web application package (WGT) or LG webOS package
(IPK) without installing or launching it.

## Inspect a package

```sh
rea inspect-tizen-package /absolute/app.wgt --json
rea inspect-webos-package /absolute/app.ipk --json
```

The MCP tools are `inspect_tizen_package` and `inspect_webos_package`. Pass the
absolute local `path`; both tools also work without an active binary session.

Tizen inspection reads the ZIP inventory and `config.xml` for widget, application,
package, version, content and privilege declarations. It reports signature files
and their retained references. `verified: false` means REA has not verified a
cryptographic signature.

webOS inspection reads the ar container, control metadata and `appinfo.json`,
then inventories the data archive. It supports the declared compression formats
and reports interesting script, native and nested-archive members with hashes
when the selected member budget permits.

These are static observations. Device deployment, Tizen native TPK packages,
decryption and signature verification are outside this workflow.

## Limits and partial results

Both tools accept per-call `max_file_bytes`, `max_entries`, `max_manifest_bytes`
and `max_member_bytes`. CLI flags use hyphens, such as `--max-member-bytes`.
Defaults are 64 MiB of input, 4,096 inventory entries, 1 MiB per manifest and
1 MiB per interesting member. Raising one limit does not raise the others.

Tizen also accepts `max_signature_reference_bytes`
(`--max-signature-reference-bytes`), from 0 to 16 MiB with a 1 MiB default.
This accounting allowance covers retained distinct reference strings and set
entries; duplicates are charged once. It is not a process memory limit.
On exhaustion, `signatures.references_complete` is false and the result explains
the controlling limit. A zero allowance still reports signature presence.

webOS also accepts `max_metadata_bytes` (`--max-metadata-bytes`), from 1 byte
to 16 MiB with a 1 MiB default. It bounds retained tar path and link text,
including repeated report fields, independently of decompression. The allowance
counts estimated UTF-8 JSON bytes across the control and data archives. A refusal
names this parameter and retains completed control metadata when available.

webOS Zstandard decoding uses the shared `zstd.max_frames` runtime setting,
which can be seeded with `REA_ZSTD_MAX_FRAMES`. See
[analysis settings and recovery](../../reference/limits-and-recovery.md).

Read coverage and limitations with the inventory. An unread interesting member
has no hash; a missing or unreadable manifest cannot establish absent metadata.
Incomplete ZIP record validation remains unknown. A webOS
`coverage.total_entries` of `null` means the data archive has not been examined,
not that it is empty.

When a later archive fails, the operation remains an error and retains earlier
observations in `details.partial_observation`. Do not discard those facts or
present the failed inspection as complete. Nonzero bytes after a tar end marker
also prevent complete coverage.

Use `detail: "summary"` for a compact response. Retained Evidence and
`inspect_analysis_view` provide the complete result and paged JSON.
