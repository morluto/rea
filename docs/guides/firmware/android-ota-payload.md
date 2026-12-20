# Android OTA update payloads

`inspect-artifact` and `extract-artifact` recognize a CrAU v2 `payload.bin`
from Android A/B and virtual A/B OTA packages by the four-byte `CrAU` magic,
independent of the file name. They read the local header and
`DeltaArchiveManifest` protobuf without applying the update, verifying
signatures, or executing postinstall.

The same domain facts and artifact reader serve CLI and MCP. The root is an
archive with unknown executable architecture. Major version 2 is supported;
a readable major version other than 2 is refused. Version 1 Chrome OS-style
headers are that refusal, not a different container.

```sh
rea inspect-artifact ./payload.bin --detail summary \
  --evidence_output payload.evidence.json --json
rea extract-artifact ./payload.bin --json
```

With MCP, `open_binary` then `inspect_artifact` with `detail: "summary"`
retains the complete Evidence. Use `inspect_analysis_view` and its
`parent_evidence_id` for exact logical paths and selected fields.

## Header, manifest and signatures

Root `format_metadata` records the 24-byte v2 header (magic, major version,
manifest size, metadata signature size, manifest and blob offsets) and the
decoded manifest: `block_size`, `minor_version` (`0` is a full payload;
greater than `0` is a delta), `max_timestamp`, `partial_update`,
`security_patch_level` when present, dynamic partition groups, Virtual A/B
flags (`snapshot_enabled`, `vabc_enabled`, `vabc_compression_param`) and
`apex_info` entries.

The summary view keeps those header and manifest scalars under kind
`android-ota-payload-summary` and replaces the partition, dynamic partition
group and `apex_info` arrays with `partition_count`,
`extractable_partition_count`, `dynamic_partition_group_count` and
`apex_info_count`. The complete Evidence and the paged inventory views keep
every array.

Each partition is an occurrence (`boot.img`, `system.img`, …) with its
`new_partition_info` size and SHA-256 hex, optional `old_partition_info` for
deltas, version, postinstall fields, operation counts by type (unknown
enumerators stay `unknown`), total blob data length, merge operation count
and `estimate_cow_size`. Operation types include REPLACE, ZERO,
REPLACE_BZ/XZ/ZSTD, SOURCE_COPY, BSDIFF family, PUFFDIFF, ZUCCHINI and
LZ4DIFF.

Check each occurrence's `format_metadata.name` before matching partitions
across payloads. REA assigns paths in manifest order and skips suffixes
already in use. Two inventories can both have complete coverage and list
`boot-2.img` for different partition names.

| Names in manifest order          | Path for the partition named `boot-2` | Name behind `boot-2.img` |
| -------------------------------- | ------------------------------------- | ------------------------ |
| `boot`, `boot-2`, `boot`, `boot` | `boot-2.img`                          | `boot-2`                 |
| `boot`, `boot`, `boot`, `boot-2` | `boot-2-1.img`                        | `boot`                   |

In the second payload, the third `boot` already occupies `boot-2.img`.
Keep the inventory with the extracted files to preserve that distinction.

Repeated encodings of the singular old/new `PartitionInfo` messages merge
their fields under Protobuf rules. A later size-only or empty message does
not erase an earlier declared hash; a repeated scalar field keeps its last
value. The resulting size and hash feed both inventory and extraction.

Metadata and payload signature blobs are counted from the `Signatures`
protobuf. A payload signature is declared when both `signatures_offset` and
`signatures_size` are present. Inventory preserves a lone field as manifest
metadata and leaves the payload signature blob size and count null.
`signatures_verified` is always `false`: sizes and counts are
facts, not a cryptographic check. `payload_properties.txt` and
`META-INF/com/android/metadata` beside a zip member are out of scope. A zip
that already lists `payload.bin` still classifies that member by `CrAU`
magic; zip inventory does not recurse into its partitions.

A null `payload_signature_count` can also mean the declared signature
could not be read. For example, take a payload with a complete REPLACE
operation for `boot.img` followed by a four-byte signature blob. Inspect
the root metadata with `inspect-artifact --detail complete --json`.

| Stored signature blob              | `payload_signature_blob_size` | `blob_truncated` | `payload_signature_count` |
| ---------------------------------- | ----------------------------- | ---------------- | ------------------------- |
| One encoded entry (`0a 02 aa bb`)  | 4                             | `false`          | 1                         |
| Last byte missing                  | 4                             | `true`           | `null`                    |
| Malformed protobuf (`0f ff ff ff`) | 4                             | `false`          | `null`                    |

In the last case the limitations name the signature parsing failure.
All three inventories can report `hash_status: "verified"` for `boot.img`.
That status applies to the partition bytes. It says nothing about the
authenticity of the update.

Bytes outside all declared operation data and the payload signature leave
inventory coverage `unknown`, including gaps before or between those ranges.
When the declared blob fits in the file, REA reports their byte count and
first file offset while retaining the declared partition entries. Truncated
blobs keep their truncation limitations. Metadata and payload signature bytes, including
their internal padding, remain within their declared ranges.

## Extraction

A partition is reconstructed only when every install operation is REPLACE,
ZERO or REPLACE_ZSTD (via `node:zlib` zstd), the new size is known and at
most 32 MiB, and every needed blob extent is present. When an operation
declares `data_sha256_hash`, REA checks its stored blob bytes before writing
or decompressing them. A mismatch prevents reconstruction. The reconstructed
image is checked against `new_partition_info.hash` when that hash is
present. Any other operation type leaves the occurrence inventoried with
`hash_status: unavailable` and refuses extraction of that member.
A full extraction fails if any partition is unavailable.

Check each partition's `extractable` and `operation_counts` fields before
ruling out extraction. A `delta` payload with `minor_version: 4` can
still yield a complete `boot.img` using only REPLACE operations. A partition
that requires SOURCE_COPY needs bytes from an earlier image and remains
unavailable. REA does not apply the update to that earlier image.

A truncated file whose header and manifest still fit keeps the partition
table and records that the blob was truncated. An incomplete signature is
skipped, with its declared size retained and its count left unknown. Manifest
and signature size limits apply only when those regions fit in the file. A
payload cut inside the 24-byte header, including one that ends inside the
`CrAU` magic, or before the declared manifest ends returns `unsupported_target` with `details.failure_kind` `truncated`,
`details.offset` and `details.field` (`header` at 0, or `manifest` at 24),
and `details.available_bytes` and `details.required_bytes`. If the manifest
shows that operation bytes end beyond the payload, inventory reports unknown
coverage and marks the affected partition unavailable for extraction. A short
operation read during domain reconstruction carries a `data` extent relative
to the payload blob.

## Bounded work

The reader admits at most 16 MiB of manifest, 4096 partitions, 65,536
operations per partition, 262,144 operations in total, 1,048,576 source
and destination extents in total, 1 MiB per signature blob, 64
signatures, 256 dynamic groups, 4096 dynamic-group partition-name entries
in total and 4096 apex entries. Those ceilings are resource policy. Shared
artifact identity hashing has separate
cost. Partition reconstruction is bounded at 32 MiB per image and runs when
a member is opened, not during inventory of the manifest. REPLACE_ZSTD
decode is bounded to destination extent bytes, never above that 32 MiB
extract ceiling. Opening a partition refuses when distinct operation blob
bytes exceed the 32 MiB operation-data budget.

## Verification scope

Source and compiled CLI/MCP tests cover synthesized CrAU v2 full and delta
payloads, Virtual A/B and apex fields, unknown operation types, v1
refusal, truncated blobs with a complete manifest, oversize counts,
malformed protobuf, hash match and mismatch, nested zip member
classification, REPLACE_ZSTD output past destination extents, and
distinct operation blob data past the read budget. Signatures are not
verified against device keys. Delta and compressed operations other than
REPLACE_ZSTD are not applied. A public factory OTA image is not required
for these fixtures.
