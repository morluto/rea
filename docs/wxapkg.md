# WeChat mini-program wxapkg archives

`inspect-artifact` and `extract-artifact` read plaintext WeChat mini-program
package (`.wxapkg`) containers without running WeChat or an unpacker. The
plaintext form starts with a `0xBE` mark and an 18-byte big-endian header:
an unknown `info` field producers leave zero, the member-table byte length,
the member-data byte length, a `0xED` mark and the member count. Producers
either count only the name/offset/size rows in that table length or include
the four-byte member count as well; both declarations are accepted. The table
region then carries one name/offset/size row per member; member bytes are
stored verbatim at absolute file offsets.

Inspection retains the header facts: `info`, index and data lengths, member
count and directory status. Members retain declared source paths, absolute
carrier offsets and declared sizes, so `source_location` reports real file
positions. Member reads only examine their declared range in bounded 64 KiB
chunks. Carrier freshness is checked when a member is opened and after its
stream completes. Reader close cancels and joins outstanding streams before
releasing its descriptor.

Encrypted PC-client packages start with the `V1MMWX` magic instead of the
plain header. They keep their format identity but report `encrypted`
directory status with unknown coverage: member identities and bytes remain
unknown and no decryption is attempted, so extraction refuses with a typed
error rather than producing ciphertext. A file that ends just before the last
`V1MMWX` byte is reported as truncated with `field: "magic"` and its available
and required byte counts.

For a damaged plaintext package, check `details.failure_kind` in the
`inspect-artifact --json` response.

- `truncated` covers a declared table or data region that extends past
  the file. A file ending just after the `0xED` mark also reports
  `truncated`, with 14 bytes available and 18 required for the header.
  Retrieve the complete package.
- `malformed` covers a declared index length too small for the declared
  row count, invalid UTF-8 member names, and inconsistent member extents.
  All members must fit the data region under the same index-length
  convention.

Coverage is complete only when the header, the parsed rows and the members
account for every file byte. Members may share one stored range, so their
union is measured. Unused index bytes after the last row, gaps between members
and bytes after the last member belong to no entry. Coverage is then unknown,
and a limitation gives their total length, range count and first offset.

## Locate the first member when index lengths match

Read the member's `source_location.offset` before seeking into the file.
Adding `index_length` to 18 can skip the first four data bytes when the
producer includes the member count in the index length.

For example, a one-byte file named `a.js` needs a 16-byte table row.
These three packages report `directory_status: "available"` and
`data_length: 1`.

| What the producer counts  | `index_length` | Member offset | Coverage   |
| ------------------------- | -------------- | ------------- | ---------- |
| Row only                  | 16             | 34            | `complete` |
| Member count and row      | 20             | 34            | `complete` |
| Row and four unused bytes | 20             | 38            | `unknown`  |

The last two headers give the same lengths. Only the last package has
a gap. Its limitation identifies four unclaimed bytes starting at offset
34, immediately after the row.

## Extract members that share a logical path

A producer can prefix a member name with `/`. For example, `/pages/home.js`
and `pages/home.js` both have the logical path `pages/home.js`. Inventory
can be complete even though extracting both together fails with a path
collision.

Run `rea inspect-artifact app.wxapkg --detail complete --json` and compare
`format_metadata.source_path` and `format_metadata.index` on the two
occurrences. Set `member_id` to the desired `occurrence_id` and extract it
into a fresh directory. Use a separate directory for the other occurrence.

```sh
rea extract-artifact app.wxapkg --occurrence-id "$member_id" --output-root "$PWD/selected" --json
```

## Resource bounds

These are resource policies, not format maxima, and each is a per-call field
of `artifact_limits` on `inspect_artifact` and `extract_artifact`; a refusal
reports the field in `details.reader_limit`
([artifact reader admission](reference/limits-and-recovery.md#artifact-reader-admission)).
`wxapkg.table_bytes` (default 16 MiB) bounds the encoded member table, and its
buffer, parsed rows, retained entries and escaped path projections share
`wxapkg.directory_bytes` (default 64 MiB), reserved before allocation. A
declared member name is limited to 64 KiB. A reader admits four active member
streams. `artifact_limits.expanded_bytes` bounds archive plaintext work;
omitted, it is the larger of 256 MiB and 500 times carrier size. Every declared
member extent is charged, including aliases that overlap one stored range. A
separate member-I/O budget, derived from that admission, allows four times the
larger of 1,024 and the sum of the member count and declared 64 KiB plaintext
chunks, bounding repeated tiny-member reads independently of output bytes.

### Budget for members that share bytes

Suppose `a.js` and `b.js` both declare four bytes at offset 50 in a
54-byte package. The first 50 bytes hold the header and both directory
rows. The shared range accounts for all four remaining bytes, so the
inventory can have complete coverage. Reading both members still requires
an eight-byte expansion allowance.

```sh
rea inspect-artifact alias.wxapkg --artifact-limits '{"expanded_bytes":7}' --json
rea inspect-artifact alias.wxapkg --artifact-limits '{"expanded_bytes":8}' --json
```

The first call returns `resource_constraint` and names
`artifact_limits.expanded_bytes` in `details.reader_limit.parameter`.
The second lists both members with identical `source_location` ranges.
Changing the delivery detail alone leaves the admission limit in place.

## CLI

```sh
rea inspect-artifact app.wxapkg --detail summary \
  --evidence_output evidence/package.json --json
rea extract-artifact app.wxapkg --json
```

Detection is byte-based on the `0xBE`/`0xED` marks or the `V1MMWX` magic, so
`.wxapkg`, `__APP__.wxapkg` and extensionless cache files all classify as
`wxapkg` containers. Compact delivery keeps complete Evidence in the
requested bundle.

## Delivery budget

`inspect_artifact` and `extract_artifact` are agent-budget operations. With
`detail` omitted, the CLI returns complete Evidence inline when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget)
and delivery facts for larger results. A summary accompanies those facts when
it fits. Follow `delivery.next` to page the saved result with
`rea inspect-analysis-view`. To save an inspection result that has no retained
copy, rerun the inspection with `--evidence_output PATH`. When a completed
extraction cannot cache its Evidence, it returns the complete Evidence inline.
`--detail complete` returns the complete result inline
within the transport limit. On the CLI, `--detail summary` requires
`--evidence_output PATH` to keep the complete Evidence in the requested bundle.

On MCP, a session that retains Evidence and offers `inspect_analysis_view`
returns the summary above the budget; other sessions return complete Evidence
within the transport limit. If the summary is withheld, the
`resource_constraint` error carries the paging call at
`details.reported_limits.agent_budget.next`. `detail: "summary"` retains the
complete Evidence and returns its summary, then page it with
`inspect_analysis_view` kind `inventory` for inspection or
`artifact-extraction` for extraction. `detail: "complete"` requests full
inline Evidence within the transport limit.

## Verification scope

Synthetic fixtures cover plaintext headers, multiple members, empty members,
chunked reads, unicode and dotted names, malformed marks, truncated tables,
invalid UTF-8, table and directory-budget admission, member extents inside
the header, the index, or beyond the declared data region, a data region
declared past the file, unused index bytes and bytes after the last member, a one-byte member whose table length includes the
member count, an overstated first row consuming its successor, V1MMWX
packages, cancellation inside member reads, paused iteration, close during
I/O, cleanup retry, stream capacity and carrier freshness. Compiled
full/compact MCP tests cover inventory and extraction.

Real producer verification used plaintext `0xBE` packages from a local macOS
WeChat mini-program cache (`__APP__.wxapkg` main packages and
`__PLUGINCODE__.wxapkg` plugin packages across three distinct app
directories): every member extracted byte-identical to its declared carrier
range, including `__plugin__/`-namespaced members and the producer's
root-prefixed (`/name`) member convention. A cached `V1MMWX` PC package
reports the encrypted directory state with unknown member facts and refuses
extraction.

`wxml`/`wxss` source recovery, compiled bundle semantics, subpackage
relationships and runtime behavior are outside this container reader's
verification scope.

Artifact comparison pairs members by their package-relative paths and
compares their bytes. It does not compare `wxapkg` or `wxapkg-entry`
metadata: header fields repeat the package bytes, `index` is layout, and
`source_path` keeps a producer root prefix that the occurrence path strips.
