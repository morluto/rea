# Node.js single executable applications

REA inventories injected Node.js SEA blobs through `inspect-artifact` /
`inspect_artifact` and materializes their contents through `extract-artifact` /
`extract_artifact`. It never runs the application or deserializes V8 snapshots
or code cache.

```sh
rea inspect-artifact ./application --json
rea inspect-artifact ./application --detail summary --evidence_output evidence.json --json
rea extract-artifact ./application --json
```

For MCP, open the carrier with `open_binary`, then call `inspect_artifact`.
Summary delivery retains the complete Evidence: use `parent_evidence_id` with
`inspect_analysis_view` to request particular inventory paths and fields.
Extraction returns a fresh `output_root`; analyze that extracted directory with
`analyze_javascript_application`. Snapshot-only applications have no recovered
main script and receive no JavaScript next probe. Neither does a main script
whose logical path lacks a JavaScript source suffix, such as `main`, because the
analyzer selects extracted files by suffix.

## Delivery when detail is omitted

`inspect_artifact` and `extract_artifact` are
[agent-budget operations](reference/limits-and-recovery.md#agent-result-budget).
With `detail` omitted, the CLI returns complete Evidence inline when it fits
the agent result budget. A larger CLI result returns the delivery facts and a
retained summary when it fits, saving the complete record to the
`evidence_bundle.path` it reports. Follow `delivery.next` to page that record.
If inspection reports `delivery.retained: "not-retained"`, use
`delivery.rerun.retained` to repeat the inspection and save it, or
`delivery.rerun.complete` to print it inline. Extraction writes files and
cannot recover the same result by rerunning. If automatic retention cannot
save a completed extraction, the CLI delivers its complete Evidence inline.
Failures while publishing a bundle are reported separately.

MCP applies the same budget when the session retains Evidence and offers
`inspect_analysis_view`. A larger result returns a retained summary and
`delivery` facts; page the complete record with `delivery.next`, which is the
same call at `details.reported_limits.agent_budget.next` when the summary is
replaced by a `resource_constraint` error. Other MCP sessions return complete
Evidence within the transport limit. An extraction's summary keeps the
written-file list behind inspect_analysis_view kind `artifact-extraction`.

`--detail complete` / `detail: "complete"` requests full inline Evidence even
when it exceeds the agent result budget; the MCP transport limit still
applies. For explicit CLI summary delivery, combine `--detail summary` with
`--evidence_output` to save the complete record. Delivery does not change which
files are inventoried or extracted: a retained summary still describes the
same complete inventory and extraction result.

## Recognition and evidence

The container format is `node-sea`. REA locates Mach-O sections named
`__NODE_SEA_BLOB` in `NODE_SEA` or `__NODE_SEA`, ELF notes owned by
`NODE_SEA_BLOB`, and PE RCDATA resources named `NODE_SEA_BLOB`. PE resource
locations come from the shared PE resource parser. ELF program-header
`PT_NOTE` segments are authoritative, as at runtime; `SHT_NOTE` sections are
read only when no program-header table is readable, because injectors can
leave stale section entries. The section fallback requires a valid direct
`e_shnum` count and an uncompressed note section to establish a raw blob
offset. A short remainder after the last ELF note must be zero padding.
A PE without a `NODE_SEA_BLOB` resource name is
left to native classification. Universal Mach-O carriers
with different slice blobs are rejected as ambiguous; identical blobs are
inventoried once. Native carrier bytes keep their content hash and native
classification while the root occurrence represents the SEA container.

REA reports a named Mach-O SEA section as malformed when it declares zero-fill
or falls outside its containing segment's file or virtual address range.
The load command containing the section must be aligned and within the declared
command table. A framing failure later in that table prevents blob recovery.

**Check the carrier when no main script appears.**

An ELF inventory can still contain evidence of a damaged SEA blob.
Run `rea inspect-artifact ./program --detail complete --json` and check
the inventory's `manifest.root_format` together with `coverage` and
`limitations`. For example, compare three ELF carriers with a
`NODE_SEA_BLOB` note:

| Note contents                                    | Root format | Coverage scope and status       |
| ------------------------------------------------ | ----------- | ------------------------------- |
| Complete blob with main script `sea.js`          | `node-sea`  | `container-entries`, `complete` |
| Only the first three bytes (`20 da 43`)          | `elf`       | `root`, `unknown`               |
| The complete blob followed by an extra `01` byte | `elf`       | `root`, `unknown`               |

The last two inventories keep the ELF root without any script entries.
Their limitations distinguish a truncated blob from trailing bytes.
Check that diagnostic before concluding the carrier has no embedded
application.

Root `format_metadata` preserves raw flags, decoded flags, code path, blob
location, exec arguments and fuse observations. It includes `main_code_format`
when the blob declares `commonjs` or `module`. Main and asset children retain
their role and exact declared name in `source_path`. REA assigns logical paths
to the main script first, then to assets in blob order. It normalizes safe
relative paths to NFC before checking for collisions. A name falls back if
it is unsafe, uses the reserved `__node_sea__` namespace, or conflicts with
an already assigned path. The earlier entry keeps its path.

Main scripts fall back to
`__node_sea__/main.mjs` for a declared module or `__node_sea__/main.cjs` for
the earlier and CommonJS layouts. Assets fall back to
`__node_sea__/assets/<ordinal>` using their zero-based order in the blob.

For example, with main script `main.js` and assets `main.js`, `folder/item`,
and `folder` in that order, the script keeps `main.js`. The first asset
becomes `__node_sea__/assets/0`. The second keeps `folder/item`, so the
third cannot use `folder` as a file and becomes `__node_sea__/assets/2`.
Swapping the last two assets gives `folder` its own path and moves
`folder/item` to `__node_sea__/assets/2`.

The original declared name remains in `source_path`, including an empty
asset key. Snapshots and code caches use
`__node_sea__/snapshot` and `__node_sea__/code-cache`. Extraction materializes
the logical paths through the shared path-containment and collision rules and
never overwrites existing files.

The fuse scan independently records `set`, `unset`, `absent`, or `conflicting`.
An unset fuse with a present blob is reported as a limitation. These are static
sentinel observations, not proof of runtime activation: sentinel-like text in
script or asset bytes also participates in the scan.

Complete member coverage can coexist with `fuse_state: "conflicting"`.
For example, consider an ELF carrier with a set sentinel and a 48-byte
asset named `note.txt` containing the same sentinel ending in `:0`.
Run `rea inspect-artifact app --detail complete --json` and check the
root's `format_metadata`. The report has `fuse_sentinel: null` and a
`fuse_contradiction` explaining the disagreement. Changing only the
asset's final digit to `1` gives `fuse_state: "set"`.

The report gives member ranges but does not list the byte offsets of
matching strings. To locate them in the carrier, run:

```sh
LC_ALL=C grep -aobE 'NODE_SEA_FUSE_[0-9a-f]{32}:[01]' app
```

Compare the zero-based offset before each match with the members'
`source_location` ranges. For example, if `note.txt` starts at 431 and
spans 48 bytes, a match at 431 lies inside the asset. A match at 511
lies outside it. The asset contributes to the scan even though it
contains ordinary text.

A file that ends inside a trailing fuse sentinel is not given one of those
observations. When the file's final bytes are a proper prefix of the 48-byte
record (`NODE_SEA_FUSE_`, 32 lowercase hexadecimal hash digits, `:`, and one
state digit) and include the complete `NODE_SEA_FUSE_` prefix, inspection
fails with `failure_kind: "truncated"` and a message naming the sentinel's
starting file offset. This also applies when an earlier complete fuse recorded
a conflicting state. A complete sentinel with an invalid state spelling, or one
followed by more file data, keeps its existing classification.

Artifact comparison uses each member's runtime role and exact source key as
semantic metadata. Unicode-normalized graph paths do not erase differences in
runtime asset keys. For members paired at the same logical path, a directory
index change alone does not change the member. Ordinal-based fallback paths can
change when entries are reordered. When only one observation records member
metadata, the complete runtime member declaration remains unavailable. Original
source fields remain available in the retained Evidence.

## Supported layout and limits

The decoder reads two 64-bit little-endian layouts. The
[Node v24.10.0 layout](https://github.com/nodejs/node/blob/v24.10.0/src/node_sea.cc)
records the exec-argument extension. The
[Node v25.7.0 layout](https://github.com/nodejs/node/blob/v25.7.0/src/node_sea.cc)
also records a main code format byte. Layouts without an exec-argument extension,
32-bit length fields, big-endian blobs and unrecognized flags such as the
Node VFS flags are unsupported.
Carrier byte order is independent of blob byte order.
Both layouts use the same magic. The code-path framing distinguishes them and
leaves the producer version unknown.

Malformed magic, truncation, unknown flags or extensions, unknown main code
formats, invalid UTF-8, duplicate
raw asset keys and conflicting blob declarations fail closed with named reasons.
Exact aliases of one blob range are deduplicated before verification. Distinct
copies must have equal lengths, and their total hashed bytes cannot exceed the
carrier file size. Overlapping declarations that exceed this verification
allowance fail with a capacity limit; this release has no runtime override.
Zero padding after a complete blob is allowed. Producer admission defaults to
a 256 MiB blob, 100,000 assets whose names total at most 8 MiB, and 4,096 exec
arguments totaling at most 1 MiB of text. These are resource policies, not Node
format limits. Select `artifact_limits.node_sea` on inspection or extraction to
change them before decoding names or creating records. Asset and argument
decoding, padding scans, and inventory construction
yield in bounded batches and honor caller cancellation. Asset count and name
budgets bound retained metadata independently of stored member body sizes.

| `artifact_limits.node_sea` field |   Default | Unit and admission                                     |
| -------------------------------- | --------: | ------------------------------------------------------ |
| `blob_bytes`                     | 268435456 | Bytes in one blob, checked before reading and decoding |
| `asset_count`                    |    100000 | Asset records                                          |
| `asset_name_bytes`               |   8388608 | Aggregate raw UTF-8 asset-name bytes                   |
| `argument_count`                 |      4096 | Exec-argument records                                  |
| `argument_bytes`                 |   1048576 | Aggregate raw UTF-8 exec-argument bytes                |
| `recognition_header_count`       |      4096 | ELF header rows admitted for recognition               |
| `recognition_load_command_bytes` |   8388608 | Mach-O load-command bytes admitted for recognition     |

Exhausted recognition remains unknown, not examined absence. Inventory preserves
native-root facts or another positively recognized pack and records the exact
recognition limit inline. If extraction cannot establish a supported pack, it
refuses with that admission cause. Confirmed SEA blob admission still returns a
typed resource failure. ELF note-owner matching reads only the prefix needed to distinguish
`NODE_SEA_BLOB`; an unrelated long owner does not consume retained string space
or conceal a later SEA note. This does not change malformed framing checks.

For example, retain the same active carrier and retry an argument-count refusal:

```json
{ "artifact_limits": { "node_sea": { "argument_count": 8192 } } }
```

The CLI spelling is:

```sh
rea inspect-artifact ./application --artifact-limits '{"node_sea":{"argument_count":8192}}' --json
```

Failures report `reader_limit`, including the exact parameter, effective value,
unit, supported range and required value when known. Changes apply on the next
call without restarting REA. Delivery summary, paging and extraction selection
cannot bypass whole-manifest admission. Omitted selections stay omitted in
Evidence parameters; selecting `artifact_limits` records the accepted selection
and `effective_limits`. Those are conditional policies for encountered readers,
not a claim that every listed format was examined. The independent aggregate
member-work override is `artifact_limits.expanded_bytes`; omission keeps the
encoded-size-derived work allowance. Runtime Buffer/string representation limits
and host memory remain independent of larger selected budgets.

PE carriers additionally use the shared 512 MiB input, 65,536 directory-entry
and 8 MiB resource-metadata ceilings; the Node SEA selections do not raise those
shared PE-parser boundaries. The PE name probe follows the DOS header's PE
offset and reads the declared header records and resource directories by file
position. The ELF scan
allows one framing read per 12 carrier bytes. Both a note header and a short
table tail consume a read from that allowance, so repeated declarations
cannot drive unbounded rescans. Past that count the remaining tables are
unreadable: an ELF without a confirmed blob keeps its native classification,
and one with a blob fails closed. Snapshot and code-cache bytes remain opaque.

## Verification

Synthetic fixtures cover both blob layouts, Mach-O, ELF and PE
inventory/extraction, malformed blobs, collisions and fuse contradictions.
CLI and MCP tests exercise the same
artifact provider and advertised schemas. A CLI regression also generates a blob
with the pinned local Node version, an absolute main path and an empty asset
key, then inventories it inside a synthetic ELF carrier. This verifies the real
blob producer, not a real injected executable.

The optional real ELF lane uses Docker's official Node v24.10.0 image and pinned
postject to build a fixture, then verifies inventory and extracted script/asset
bytes without running the injected application:

```sh
npm run verify:node-sea
```

This requires Docker and network access to fetch the producer image and
postject. It creates and removes its own temporary fixture directory. A real
macOS Mach-O or Windows PE run is separate coverage; synthetic carriers do not
establish real-platform verification. No performance improvement is claimed;
whole-task tokens, CPU, memory, and cold/warm timings have not been measured.
