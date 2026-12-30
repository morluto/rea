# OCI image layouts

`inspect_oci_image_layout` / `inspect-oci-image-layout` reads one selected local
OCI image-layout directory (`oci-layout`, `index.json`, `blobs/<alg>/<hex>`)
and reports layout version, index entries, image config facts, layers, and
streamed digest verification of present referenced blobs. It does not unpack a
tar image layout, decompress layer contents, execute the image, or contact a
registry.

```bash
rea inspect-oci-image-layout /absolute/path/to/busybox.oci --json
```

The summary includes layout identity, coverage, and counts of indexes,
images, blobs, findings and limitations. The
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
controls automatic delivery on the CLI and on MCP sessions with retention
and paging.

Follow `delivery.next` when present to page the retained report. If the CLI
returns `delivery.retained: "not-retained"`, use `delivery.rerun.retained` to
rerun and save a new report, or `delivery.rerun.complete` to rerun and print
it inline. Both commands read the layout again.

If you saved the original JSON reply as `reply.json`, check whether a
complete rerun produced the same Evidence before combining the results.

```sh
rea inspect-oci-image-layout ./busybox.oci --detail complete --json > rerun.json &&
  jq -e --slurpfile original reply.json '.evidence_id == $original[0].delivery.evidence_id' rerun.json
```

A changed layer can leave `normalized_result.artifact.snapshot_sha256`
unchanged. For example, replacing one byte of a verified layer while
keeping its original filename and descriptors produces a `digest_mismatch`
finding and a different Evidence ID. The check above then prints `false`.

For explicit CLI summary delivery, combine `--detail summary` with
`--evidence_output` to save the complete report as a bundle. Read it later
through an `evidence-file` source. In an MCP session with retention,
`detail: "summary"` requests the summary directly.

Use `--detail complete` on CLI or
`detail: "complete"` on MCP to request the full report inline even when it
exceeds the agent result budget. The MCP transport limit still applies.

```sh
rea inspect-oci-image-layout /absolute/path/to/busybox.oci --detail complete --json
```

The CLI resolves relative paths against the caller's working directory; MCP requires
an absolute filesystem path. See the shared [caller-selected paths](../../reference/mcp-contracts.md#caller-selected-paths) contract for
the recorded selection:

```json
{
  "name": "inspect_oci_image_layout",
  "arguments": { "path": "/artifacts/busybox.oci" }
}
```

## Select the layout inside a tar archive

For a [tar archive](../../tar-archives.md), select the extracted directory
that directly contains both `oci-layout` and `index.json`. The inspector does
not search subdirectories. For example, if the archive contains
`image/oci-layout` and `image/index.json`, extract into a new directory under
an existing parent and inspect its `image` subdirectory.

```sh
rea extract-artifact ./image.tar --output-root /absolute/unpacked --json &&
  rea inspect-oci-image-layout /absolute/unpacked/image --json
```

If both files are at the archive root, inspect `/absolute/unpacked` directly.
For a `docker save` archive, check the files before choosing this workflow.
If the archive has `manifest.json` but lacks the OCI layout files, extracting
it will still leave the inspector without a layout. Request an OCI image-layout
export instead.

## Observations

The inline Evidence result contains the directory path, a snapshot SHA-256 of
`{layout_version, oci_layout_digest, index_digest}`, the layout version, and
the SHA-256 of `oci-layout` and `index.json`.
The snapshot digest identifies those layout documents. The Evidence subject
remains unknown because the operation does not observe a complete directory
tree digest. Verified blob digests and mismatches remain in the report.

`indexes` lists the top-level `index.json` at depth 0 and nested indexes within
`max_index_depth` (default 4, maximum 8). Each entry reports media type, digest,
size, platform (`os`, `architecture`, `variant`, `os_version`), annotations
such as `org.opencontainers.image.ref.name`, and `artifact_type` when the
descriptor declares one.

An entry can omit its platform. When it declares a platform, the
[OCI image index specification](https://github.com/opencontainers/image-spec/blob/main/image-index.md#image-index-property-descriptions)
requires both `os` and `architecture`. If either is absent, null or blank,
REA reports the incomplete platform, keeps the readable fields and marks
coverage partial. The image remains in the inventory.

`images` lists each image manifest with its `digest`, `media_type` and
`config_digest`, and the config's `architecture`, `os`, `variant`, `created`,
`author`, `user`, `env` names and values (set `include_env_values` to false to
leave the values `null`), `entrypoint`, `cmd`, `working_dir`, `exposed_ports`,
`volumes`, `labels`, `stop_signal` and `rootfs_diff_ids`. Each entry also
carries `history` (`created`, `created_by`, optional `author`, `empty_layer`,
`comment`) and `layers` (media type, compressed size, digest, whether the blob
is present). The [OCI config](https://github.com/opencontainers/image-spec/blob/v1.1.1/config.md#properties)
can name a different author for each build step. A step without an author
omits `history[].author`, even when the image has an `author`.

The image config must declare its own `os` and `architecture`. If either
is absent, null or blank, REA reports `malformed_blob_json` for the
config digest and marks coverage partial. Readable config and layer facts
remain available. An index entry's platform does not fill in missing config
fields.

Signatures, SBOMs and other files attached to an image are stored as
manifests too, so they also appear in `images`, usually with an empty config
and no `architecture`. Such a manifest or index can declare two more fields.
REA reports each one only when the document declares a usable value:

- `artifact_type`: what the content is, such as `application/spdx+json`.
- `subject`: the manifest or index it is attached to, with `media_type`,
  `digest`, `size` and `present`.

For example, an SBOM row with `subject.digest` equal to another row's `digest`
describes that image. `present: false` means REA found no regular file for the
subject at its blob path. If REA could not examine the path because it was
under a symlinked directory, `present` is `null`. A layout may leave the subject
out, so a plain absence adds no finding; a directory or symlink at the subject
blob path does.

Older artifacts can lack `artifactType` and name their type only in the config
descriptor's media type. A row without these fields is therefore not proof of
an ordinary image.

Check the config descriptor's media type when `architecture` and `os`
are both `null`. A complete inventory can include a config blob that
REA hashed without interpreting its contents.

For example, take two manifests that reference the same JSON bytes
declaring `architecture: "arm64"` and `os: "linux"`. With config media
type `application/vnd.oci.image.config.v1+json`, those values appear
in `images`. With `application/octet-stream`, both fields are `null`
and `findings` includes `unknown_media_type` for the config digest.
The `config_digest` stays the same and the blob reports `hashed: true`
in both layouts. Check that finding before concluding that the config
omits platform information.

The following command omits environment values from the CLI report.

```sh
rea inspect-oci-image-layout ./busybox.oci --no-include-env-values --detail complete --json
```

This option applies only to `images[].env`. For example, an image with
`BUILD_CHANNEL=staging` returns the name `BUILD_CHANNEL` and a null value.
If the image also records `ENV BUILD_CHANNEL=staging` in
`history[].created_by` or `staging` in a label, those strings remain visible.
Review the full report before sharing it.

Check `blobs[].referenced` before treating a file as unused. A value of
`true` means REA found a reference. When the reference graph is incomplete,
unreached files have `referenced: null` even if `present: true`. Only a
complete walk can mark them `false` and report `unreferenced_blob`. If
`nested_index_depth_exceeded` interrupted the walk, retry with a larger
`--max-index-depth` up to 8.

Present referenced blobs with a `sha256` or `sha512` digest are streamed
through SHA-256 and, for `sha512` references, SHA-512. Each blob has its own `max_blob_bytes`
hash budget (default 64 MiB, maximum 512 MiB). A referenced blob whose
digest uses any other algorithm (for example `sha1`) is not hashed at all: its
row reports presence and observed size with `hashed: false` and `sha256` and
`sha512` set to `null`, alongside an `unsupported_digest_algorithm` finding.

`findings` records missing blobs, digest mismatches, size mismatches,
unreferenced blobs, unknown media types, unsupported digest algorithms, symlink
blobs, nested-index depth exceeded, malformed nested JSON, and blob oversize.
Those conditions do not crash the inventory.

For a referenced blob with `present: false`, check `kind` before concluding
the file is missing. REA skips symbolic links even when they point inside
the layout. If the blob itself or a parent such as `blobs/sha256` is a
symlink, the row shows `kind: "symlink"` and `hashed: false`. Look for
`symlink_blob` in `findings` to identify the skipped path. A missing image
manifest has `kind: "missing"` and a `missing_blob` finding.

To verify the digest, inspect a layout with regular files under real
directories. Paths that leave the selected root are refused by the
directory admission helpers.

## Limits and failures

`max_json_bytes` limits each JSON document (`oci-layout`, `index.json`,
manifests and configs) to 1 MiB by default (16 MiB maximum). A config above
this limit stops inspection. A config that fits this limit but exceeds
`max_blob_bytes` can still supply image facts. Its blob row has `hashed: false`,
the report includes a `blob_oversize` finding and coverage is partial. To
verify its digest, retry with `--max-blob-bytes` at least as large as the
observed blob size if it fits the maximum.

Directory enumeration is limited by
`max_entries` to 4096 entries by default (65536 maximum). Decoded index,
manifest and layer descriptors are limited separately by `max_descriptors` to
65536 by default (1048576 maximum); a layer shared by many manifests is one
file but counts once per manifest that references it. Each config blob is read
once, but every image carries its own config facts, so the serialized JSON
size of the facts behind each image spends `max_config_bytes` (64 MiB by
default, 512 MiB maximum); a config shared by many manifests counts once per
image. The facts are charged rather than the config file, since sparse history
entries expand into records with null fields. Index entries keep
their digests, media types, platforms and annotations in the report across all
indexes. Manifests, indexes and index entries keep the artifact types they
declare. Accepted subjects, configs and layers keep their digests and media
types once per manifest or index that references them, and findings retain the
digest text of rejected index entries, subjects, configs and layers and the
unknown media types an index or manifest declares in its own `mediaType`.
The `max_descriptor_bytes` budget (64 MiB by default, 512 MiB maximum) charges
annotations as serialized JSON `{name, value}` records, including keys, escapes
and separators between records, and charges other descriptor text as UTF-8 bytes.
Exceeding any of these
budgets refuses the inspect and names the allowance. Nested indexes beyond
`max_index_depth` become findings and are not walked further.

A missing, malformed, or oversize `oci-layout` refuses the inspect. A missing,
malformed, or oversize `index.json` refuses with the `oci-layout` file-snapshot
hash preserved as a partial observation.

This workflow does not decompress or list layer contents. Tar image layouts are
not inspected.

Evidence retains only caller-selected controls; execution resolves omitted budgets
from the documented defaults. See the shared [per-call resource policy](../../reference/limits-and-recovery.md#per-call-resource-policies-and-selection).
