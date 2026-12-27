# U-Boot FIT images

REA inventories U-Boot Flattened Image Tree (FIT, `.itb`) files through
`inspect-artifact` / `inspect_artifact`, and materializes the stored bytes of
each image through `extract-artifact` / `extract_artifact`. Decoding is static
and needs no external tool.

```sh
rea inspect-artifact ./boot.itb --json
rea inspect-artifact ./boot.itb --detail summary --evidence_output evidence.json --json
rea extract-artifact ./boot.itb --json
```

For MCP, open the file with `open_binary`, then call `inspect_artifact`. Summary
delivery retains the complete Evidence; use `parent_evidence_id` with
`inspect_analysis_view` to read selected images and fields. `extract_artifact`
returns a fresh `output_root` containing one raw file per image.

## Recognition

A FIT is a flattened devicetree (FDT v16, v17 or a later version compatible
with v17) with a top-level `/images` node. The file name does not affect
recognition. A U-Boot control DTB with the same node also takes the FIT route.

Recognition walks the structure block up to the end of the available prefix
or the declared block, whichever comes first. File and inventory probes
normally supply up to 8,200 bytes. Large root properties can put the node
past 4 KiB and still leave its complete, padded name in that prefix. If the
name falls outside the prefix or the node is absent, a supported FDT stays
on the plain devicetree route. Use [`inspect_devicetree`](devicetree.md) to
inspect the tree. Other FDT versions are unsupported.

Recognition is a probe. The complete devicetree parse decides, so a file whose
prefix declares `/images` but whose structure is malformed fails as a
malformed FIT rather than falling back to plain classification. FIT inventory
reports nonzero structure alignment padding using the shared
[devicetree rules](devicetree.md).

## Images and metadata

Each child of `/images` is one inventory entry named `images/<unit-name>.bin`.
Use the zero-based `format_metadata.index` to recover devicetree order.
For example, if `zeta` precedes `alpha` under `/images`, the inventory can list
`images/alpha.bin` first with index 1 and `images/zeta.bin` second with index 0.

Each image draws its bytes from exactly one data source.

| Source          | Stored bytes                                                                            |
| --------------- | --------------------------------------------------------------------------------------- |
| `data`          | The embedded property value                                                             |
| `data-offset`   | `data-size` bytes at `data-offset` past the devicetree end, aligned to 4 (`mkimage -E`) |
| `data-position` | `data-size` bytes at `data-position` from the start of the file (`mkimage -p`)          |

`data-position` is read as U-Boot reads it: an offset from the start of the
FIT, not a machine address.

Image `format_metadata` (`fit-image`) records `index`, `name`, `description`,
`type`, `arch`, `os`, `compression`, `load` and `entry`, the `data_source`,
the raw `declared_offset` for external data, `image_data` (the shared-data
link), `cipher_present`, `cipher_algo`, `hash_algorithms`, `hashes_verified`,
`hashes_unverified`, `signature_count`, `signatures_unreadable` and
`signature_algorithms`. Algorithm lists are arrays. For a null declaration,
check `unreadable_fields` to distinguish absence from a parsing failure.
For example, both a missing `load` and a one-byte `load` yield `load: null`.
Only the one-byte value adds `load` to `unreadable_fields`. Hash or signature
warnings do not make unrelated declarations unknown.
`load` and `entry` fold one or two 32-bit cells into a lowercase
`0x…` value, as U-Boot does, independent of `#address-cells`.

Root `format_metadata` (`fit`) records `fdt_version`, `fdt_totalsize`,
`external_data_base` (the aligned devicetree end), the root `description`,
`timestamp` (seconds since 1970) and `address_cells`, plus
`default_configuration` and `configurations`. A missing description or
timestamp is `null`.

Image bytes are reported as stored. Compressed images are not decompressed and
ciphered images are not decrypted: entries report `encrypted: false` and the
cipher declaration in `cipher_present` and algorithm in `cipher_algo`. A missing
or malformed algorithm stays `null`; it does not establish unciphered bytes.
Embedded `image-data` links require byte-identical stored properties; external
links require matching physical ranges.

The extracted file holds the stored bytes. Direct-analysis suggestions require
`compression: "none"` and `cipher_present: false`.

## Hashes and signatures

Hash subnodes are children whose name starts with `hash`. Inventory verifies
`crc32` (4 bytes, big-endian), `md5`, `sha1`, `sha256`, `sha384` and `sha512`
over the stored bytes, the same bytes mkimage hashed after any ciphering. All
hashes of an image are computed in one streamed pass. A mismatch identifies the
image, hash node, algorithm, and the declared and computed digest. It fails
the inventory by default. Use `integrity_policy: "record-and-continue"` to
retain the inventory and report the mismatch as a contradiction. A digest with
the wrong length fails under either policy.

Other algorithms such as `crc16-ccitt`, `crc8` or `sm3_256`, a hash without a
readable `algo`, and a hash without a `value` are not verified; each is
counted in `hashes_unverified` and reported as an image limitation.

Signature subnodes (names starting with `signature`) on images and
configurations retain the total declaration count, readable algorithms and
`signatures_unreadable`. Missing or malformed algorithms carry source limitations
so unknown declarations remain distinguishable from absence. Signatures are never
verified.

## Configurations

`/configurations` is optional. Each child records its `name`, `description`,
and the image references `kernel`, `firmware`, `fdt` (base plus overlays),
`ramdisk` and `loadables`, always as lists, plus its signature algorithms.
`compatible`, `fpga`, `script`, `cmdline` and `load-only` are not reported. A
reference to a name that is not an `/images` child, and a `default` that names
no configuration, are reported as limitations and kept as declared. Each
configuration carries `unresolved_reference_count`; dangling references share one
configuration-level diagnostic while every original reference remains available.

Check `unresolved_reference_count` even when container coverage is
`complete`. The count includes each occurrence of a missing name.
For example, suppose `/images/kernel` is the only image and the default
configuration lists these `loadables`:

```json
["missing", "kernel", "missing"]
```

The report preserves all three entries in order and counts two unresolved
references. One limitation names the configuration. The inventory still
contains `images/kernel.bin`, just as it would for `["kernel"]` alone.
To list the distinct missing images, compare the declared names with the
children of `/images` and deduplicate the unmatched names.

## Facts, limitations and failures

| Situation                                                                                      | Outcome                                                               |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Malformed devicetree                                                                           | Fails as malformed                                                    |
| Short devicetree header or `totalsize` past the end of the file                                | Fails as truncated                                                    |
| No data source, more than one data source, external data without `data-size`                   | Fails as malformed                                                    |
| `data-offset`, `data-position` or `data-size` not one 32-bit cell, `image-data` not one string | Fails as malformed                                                    |
| External data outside the file, overlapping the devicetree or another image                    | Fails as malformed                                                    |
| Two images with an identical external range linked by `image-data`                             | Accepted as shared data                                               |
| A dangling, chained or mismatched `image-data` link                                            | Fails as malformed                                                    |
| Hash mismatch                                                                                  | Fails by default. Records a contradiction with `record-and-continue`. |
| Supported hash value with the wrong length                                                     | Fails integrity under either policy                                   |
| Unsupported, algorithm-less or value-less hashes                                               | Unverified, reported as a limitation                                  |
| Malformed `description`, `type`, `arch`, `os`, `compression`, `load`, `entry` or `timestamp`   | `null`, reported as a limitation                                      |
| Dangling configuration reference, missing default configuration                                | Reported as a limitation                                              |
| Nonzero bytes inside the devicetree `totalsize` that no FDT block holds                        | Coverage unknown, with a limitation                                   |
| Unexplained bytes between the devicetree and external image data                               | Coverage unknown, with a limitation                                   |
| Zero bytes at a mkimage padding or fill position                                               | Not an entry; may stay complete                                       |
| Bytes after the devicetree and its external image data                                         | Coverage unknown, with a limitation                                   |

Failures apply to the whole file and return no partial inventory.

Bytes after the devicetree and the last external image leave coverage
`unknown`. A limitation gives their size and starting offset, and the image
entries remain available. A zero-filled tail counts as `mkimage -E` padding
when its length matches the final external image's default alignment. Four
bytes is the default for all image types in older versions. Newer versions
use eight bytes for `flat_dt` images.

`mkimage -B` pads to a larger block instead. U-Boot images for Rockchip boards
use 512 bytes, and some OpenWrt images use 4,096. The file does not store the
block size. REA accepts this padding only when at least two distinct, non-empty
external data ranges fit one power of two: `totalsize` is a multiple of it, and
each later range starts at the first block boundary at or after the end of the
previous one, counting blocks from the first range.

`mkimage -E` from U-Boot 2020.07 through 2023.10 rounds `totalsize` up to the
external-data alignment without clearing the added bytes. Old bytes can remain
there. REA cannot tell them from hidden data, so coverage is `unknown`
for those files too. Later versions clear them.

Unexplained bytes can also lie inside the FIT, between the devicetree, the
aligned external-data store and later images. REA reports each interior gap
with its size and starting offset; the image entries and their declared offsets
remain available, and coverage becomes `unknown`. A gap stays complete only
when its position and length match mkimage padding or `-p` fill and every byte
in it is zero. REA reads the whole gap before accepting that fill.

## Limits

The devicetree, including any embedded image data, must be at most 16 MiB; a
larger `totalsize` fails as a memory limit. Store large images externally
(`mkimage -E`): external image bytes are streamed from the file within their declared
32-bit sizes and the resource bounds below, without loading the whole image
into memory. A FIT may declare at most 1,024 images and 1,024
configurations, and an image at most 8 hash nodes; the devicetree parser's
node, property and depth bounds also apply. These are fixed resource bounds
with no runtime override; configurable ceilings are tracked in
[#6176](https://github.com/morluto/rea/issues/6176).

Every image is charged against `artifact_limits.expanded_bytes` before any is
hashed, including images that share one range through `image-data`, because
each is hashed and extracted separately. Omitted, the budget derives from the
file size; see
[analysis settings, limits, and recovery](reference/limits-and-recovery.md).

## Analyzing an image

Inventory does not execute anything, and `load` and `entry` are declarations.
After extraction:

- inspect `flat_dt` images with [`inspect_devicetree`](devicetree.md);
- open an uncompressed image with `open_binary` using format `raw-binary`, an
  architecture matching its declared `arch`, and `entry_point` set to its
  declared `load` address; raw-binary maps file offset 0 and seeds analysis at
  `entry_point`. Automatic suggestions require nonempty bytes, an admitted
  architecture/address/extent, and a declared entry that is absent or equal to
  load. Distinct or unreadable entry declarations remain in Evidence without
  a raw-loader suggestion, since this loader cannot represent separate mapping
  and analysis entry addresses.

## Comparison

Use the shared `compare-artifacts` / `compare_artifacts` workflow for exact
component paths and stored content identities. Neither extraction nor an external
firmware engine is required. This compares the bytes exposed by this FIT reader;
it does not inspect files inside a compressed root filesystem, match renamed
components, or establish runtime equivalence.

### CLI

Retain each complete inspection while returning a summary:

```sh
rea inspect-artifact /absolute/baseline.itb --detail summary \
  --evidence_output /absolute/baseline-evidence.json --json
rea inspect-artifact /absolute/candidate.itb --detail summary \
  --evidence_output /absolute/candidate-evidence.json --json
```

The CLI returns a `{summary, evidence_bundle}` receipt. Use each response's
`summary.normalized_result.parent_evidence_id` as the corresponding
`evidence_id` below. Save this request as `comparison.json`, replacing the paths
and IDs with the returned values, then run `rea compare-artifacts comparison.json
--json`. Naming the exact complete parent avoids ambiguity when a bundle
contains several inspection or inventory records.

The CLI also accepts relative `evidence-file` paths. It resolves them from
the working directory. For example, with both bundles in the current
directory, use `baseline-evidence.json` and `candidate-evidence.json` as
the paths even if you run `rea compare-artifacts requests/comparison.json
--json`. Changing into `requests` first makes REA look for both bundles
there. If `invalid_request` reports `details.reason: "missing"`, check
`details.path` or use the absolute paths from the export receipts.

```json
{
  "left": {
    "kind": "evidence-file",
    "path": "/absolute/baseline-evidence.json",
    "evidence_id": "COMPLETE_BASELINE_EVIDENCE_ID"
  },
  "right": {
    "kind": "evidence-file",
    "path": "/absolute/candidate-evidence.json",
    "evidence_id": "COMPLETE_CANDIDATE_EVIDENCE_ID"
  }
}
```

### MCP

For each file, call `open_binary` with its path, then `inspect_artifact` with
`{"detail":"summary"}`. Opening the second file retains the first inspection's
Evidence. Compare the two complete parent IDs without resending their graphs:

```json
{
  "name": "compare_artifacts",
  "arguments": {
    "left": {
      "kind": "retained-evidence",
      "evidence_id": "COMPLETE_BASELINE_EVIDENCE_ID"
    },
    "right": {
      "kind": "retained-evidence",
      "evidence_id": "COMPLETE_CANDIDATE_EVIDENCE_ID"
    }
  }
}
```

The result counts unchanged, added, removed, changed, unknown and contradictory
paths, returning every delta inline with source Evidence links. The root `.` is
the outer FIT and is counted separately from `images/<unit-name>.bin`. A changed
outer hash therefore does not imply every component changed. Additions and
removals require complete container-entry coverage; ambiguous duplicate paths or
missing observations cannot prove absence or equivalence.

Artifact comparison includes an image's payload interpretation, including load
and entry declarations. Equivalent external offset forms and inventory positions
leave those declarations unchanged. Unavailable interpretations remain unknown,
while independently known changes survive; a changed row with an `availability`
dimension does not establish the unavailable field's value.

For supporting facts, batch selected paths rather than requesting the entire
inspection again:

```json
{
  "name": "inspect_analysis_view",
  "arguments": {
    "source": {
      "kind": "retained-evidence",
      "evidence_id": "COMPLETE_BASELINE_EVIDENCE_ID"
    },
    "view": {
      "kind": "inventory",
      "collection": "occurrences",
      "logical_paths": ["images/kernel-1.bin", "images/fdt-1.bin"],
      "fields": [
        "artifact_id",
        "logical_path",
        "hash_status",
        "source_location",
        "source_path"
      ],
      "offset": 0,
      "limit": 64
    }
  }
}
```

Read `collection: "nodes"` with those `artifact_ids` and `fields: ["sha256",
"size"]` to obtain content facts. Join by `artifact_id`, not array position.
Continue using the returned page metadata when necessary. Source locations are
ranges in the original FIT, not decoded filesystem offsets. Complete Evidence
remains available through the retained parent and `export_evidence_bundle`.
Summary and field selection reduce delivery only; they do not skip inventory
hashing or change coverage.

## Verification

Synthetic fixtures with computed hashes cover embedded, `data-offset` and
`data-position` layouts, shared data, overlap and bounds failures, every
verified hash algorithm, configurations, resource limits, inventory,
extraction and reader lifecycle. CLI and stdio MCP tests exercise the same
artifact provider and advertised schemas. Real U-Boot `mkimage` 2023.01 output
has also been verified for embedded, `-E -B 0x200`, and
`-E -p 0x2000 -B 0x200` layouts, with byte-exact extraction checked against
`dumpimage`. The OpenWrt 24.10.3 ABT ASR3000 recovery FIT was checked against
`mkimage`, `fdtget` and `dumpimage`, including its kernel, initrd and devicetree.
No image was executed.

For small containers, complete delivery avoids an additional view request.
Choose summary and selected views when the omitted facts justify that extra
request; summary delivery does not reduce the underlying inventory work.

The component comparison workflow was additionally checked on the official
[OpenWrt 24.10.0](https://downloads.openwrt.org/releases/24.10.0/targets/mediatek/filogic/)
and [24.10.1](https://downloads.openwrt.org/releases/24.10.1/targets/mediatek/filogic/)
`abt_asr3000-initramfs-recovery.itb` images (8,519,680 and 8,585,216 bytes).
Their SHA-256 values are
`083b174e81ed373f2d2f2ea5366f9291767d95375383528fd6b9955ad815b85a` and
`41129cce68ad6269e5c8c48ef110f97682d6c4202ff2198bfd0d300c3dac132a`.
An independent FDT byte-range/hash oracle found changed kernel and initrd bytes
and an identical DTB. Both files end in zero padding to a 64 KiB boundary (4,840
and 57,756 bytes after the devicetree, which embeds every image), so their
coverage is `unknown`. REA reported the two changed components and the changed
outer `.`, and the identical DTB as unknown rather than unchanged. A controlled
copy changing only the root timestamp reported `.` changed and all three
components unknown. Public
CLI comparison of the exported source Evidence matched the MCP Evidence exactly;
summary and selected inventory views matched the independent ranges and hashes.
These checks did not decompress either initrd or execute the firmware.
