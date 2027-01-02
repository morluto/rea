# macOS flat installer packages

`inspect-artifact` and `extract-artifact` read local macOS flat installer
packages (`.pkg` files whose bytes start with `xar!`) without expanding them
with `pkgutil`, running installer JavaScript, or verifying the XAR signature.
The same domain facts and artifact reader serve CLI and MCP. The reader is
portable: Linux and Windows hosts inventory the same bytes as macOS.

A flat package is an XAR archive. The 28-byte header names the zlib-compressed
table of contents (TOC). The TOC XML lists each stored file's name, type, heap
offset, archived and extracted sizes, encoding, and the checksum values the
archive recorded. REA compares each file's extracted contents with its
`extracted-checksum` when that is SHA-1, SHA-256 or MD5. A mismatch is an
integrity error, or a recorded contradiction under
`--integrity-policy record-and-continue`. Archived checksums and other
algorithms are reported and not compared. Heap ranges that extend past the file are refused and
omitted; other TOC files stay visible.

A product archive carries a `Distribution` document plus nested
`*.pkg/PackageInfo` component packages. A component package carries
`PackageInfo` at the archive root. The `Distribution` root element can be
`<installer-gui-script>` or the older `<installer-script>`, which some
projects still write. REA reads both the same way. Inventory reports title, `pkg-ref`
identifiers, versions and `installKBytes`, the choices outline,
`allowed-os-versions`, and text lengths for installer checks. Each
`PackageInfo` contributes identifier, version,
install-location, auth, `postinstall-action`, bundle entries, and declared
preinstall/postinstall names. A bundle with a declared `CFBundleShortVersionString`
reports it as `cf_bundle_short_version` alongside the build version in
`cf_bundle_version`.

### Bundles and install scripts in PackageInfo

`bundles` lists each `<bundle>` under `<pkg-info>`, the bundles nested inside
it, and those that older files describe inside `<bundle-version>`. A
`<bundle-version>` entry is treated as a reference and not listed when it has no
`path` or repeats the `path` of a bundle directly under `<pkg-info>`. A nested
bundle has `parent_index`, the position of its
parent in `bundles`, and its `path` starts from that parent. For example,
`./Contents/Frameworks/Growl.framework` with `parent_index: 0` is inside the
first bundle.

`preinstall` and `postinstall` name the package's own scripts. If only bundles
bring a script, the field names the first of those. A package can declare more:
`pkgbuild` accepts separate scripts for each bundle, and some files repeat an
element. `install_scripts` then lists every `<preinstall>` and `<postinstall>`
in file order, with `component_id` naming the bundle a script belongs to, or
`null` for the package's own. It is omitted when the two fields already cover
all of them. Other script elements, such as `<preflight>`, are not reported.

### Reading installer check lengths

In `distribution`, `installation_check_script_bytes` and
`volume_check_script_bytes` are `null` when the corresponding check element
is absent. For a present check, REA counts UTF-8 bytes of the child
`<script>` text or, if there is no such child, the check's text content.

For example, `<volume-check script="checkVolume()"/>` reports `0` because
the expression is in an attribute. Two spaces between the opening and
closing tags count as two bytes. Inspect the original `Distribution` to
identify the expression a check references.

### Allowed OS versions from volume-check

`allowed_os_versions` collects the `os-version` children of a top-level
`<allowed-os-versions>` element and of an `<allowed-os-versions>` element
inside `<volume-check>`. Top-level entries come first, followed by the
volume-check entries. Each entry keeps its declared `min` and `max` strings.
When an entry declares `before`, REA also reports that exclusive upper
bound. For example, `<os-version min="13.0" before="14.2"/>` produces
`{"min":"13.0","max":null,"before":"14.2"}`. This range excludes 14.2.
Entries without `before` omit the field.

`pkg-ref` rows, choices entries and both groups of `os-version` entries count
together against the Distribution metadata-record allowance described under
[Bounded work](#bounded-work-and-retained-facts).

`Scripts` and `Payload` members containing raw or gzip-compressed odc cpio
(`070707`) are expanded into nested occurrences (path, mode, uid/gid, size, symlink
target). `preinstall` and `postinstall` presence is explicit. Script bytes are
not executed. `pbzx` (xz-chunked) payloads keep the stored `Payload` member
and record a typed unsupported-compression refusal; Distribution, PackageInfo
and Scripts inventory still appear. `Bom` is reported by presence and size
only.

For a cpio hard link, `format_metadata.extracted_size` can differ from
the size in its own odc header. For example, take two regular files with
device 7, inode 12 and link count 2. If `alias.txt` has no stored body
and `original.txt` follows with eight bytes, both occurrences report
eight bytes and extraction writes the same contents to both paths.
Changing only the alias's device to 8 leaves it empty. Compare the
device as well as the inode before attributing a size difference to
missing data.

When the TOC names a signature or x-signature, inventory reports the
algorithm and the embedded certificate subject's and issuer's common names
through `node:crypto` `X509Certificate`. Verification is always
`not_verified`.

Coverage is complete only when the header and TOC extents are accounted for
and the heap ranges that the TOC declares account for every heap byte: each
file's data, each extended attribute's data, the TOC checksum, and the
signature and x-signature blobs. Nonzero header bytes past the 28-byte header,
bytes inside the declared compressed TOC extent after the TOC zlib stream, a
`toc_length_uncompressed` that disagrees with the inflated TOC, a stored TOC
checksum that differs from the digest of the compressed TOC or cannot be
checked, and heap bytes
after the last range or in a gap between ranges leave coverage `unknown`, and
a limitation names the relevant sizes and, for unaccounted bytes, their first
file offset. The one exception is a notarization ticket
that `xcrun stapler staple` appended after the heap: a 16-byte `t8lr`
terminator trailer, the ticket, and a 16-byte `t8lr` ticket trailer that names
the ticket length, both trailers at version 1. That layout is accounted for
and reported as `stapled_ticket` (ticket file offset, length, streamed
`sha256`, and observed 4-byte `magic`: `"s8ch"` when the ticket begins with
ASCII `s8ch` or `"unknown"` otherwise, or `null` when there is none). The
ticket is hashed in bounded 64 KiB chunks without contacting Apple online
services. Coverage stays `complete` when every extent is accounted for, with
a limitation stating that a stapled ticket's cryptographic validity and
revocation are not checked against Apple online services, or that an absent
staple does not prove the package was not notarized. Evidence written before
tickets were recognized omits `stapled_ticket`; Evidence written before ticket
digests were recorded omits `sha256` and `magic`.

Check whether inspection reached inventory. For example, if `installer.pkg`
contains only `xar`, `rea inspect-artifact installer.pkg --json` returns
`target_unavailable` before opening the package. With all four bytes of
`xar!`, the same command returns an inventory whose root
`format_metadata.refusals` includes `truncated-header`. For this four-byte
file, the refusal reports `offset` 0, `extent.availableBytes` 4 and
`extent.requiredBytes` 28. Coverage stays unknown.

The inventory reader itself also recognizes a `.pkg` file containing only
`x`, `xa`, or `xar`. It preserves those bytes in `format_metadata.xar.magic`
and records `truncated-header` on the root. A longer file beginning with
`xar` followed by a byte other than `!` does not match.

Malformed or truncated input keeps what was safely read: a short header, a TOC
that extends past EOF, a zlib inflate failure, an out-of-bounds heap range, a
declared extracted-size that disagrees with the decoded member, or garbage
cpio headers become named refusals on the root metadata rather than silent
zeros. Counts above the fixed TOC and cpio allowances fail as a capacity
limit.

If a raw `Payload` ends partway through the odc magic (for example, `07070`),
the reader keeps the stored member and reports `unknown` coverage. Check
`format_metadata.refusals` on the root for `cpio-malformed` with the message
`cpio odc header is truncated`. A mismatched prefix such as `07071` instead
produces `unsupported-compression`. A `Payload` that holds only the first gzip
magic byte (`1f`) is treated as a cut gzip stream: the refusal is
`gzip-inflate` with the message
`gzip payload is truncated before the gzip stream ends`.

The cpio trailer must declare a zero size. Zero padding after the trailer is
accepted. If non-zero bytes follow it, the reader keeps the preceding members,
reports `unknown` coverage, and names the first non-zero offset in the decoded
cpio stream. Bytes after the gzip stream of a compressed `Scripts` or `Payload`
are treated the same way: the refusal is `gzip-inflate`, and the
offset in its message counts from the start of the stored member. If the cpio
data is also damaged, both refusals are listed. Bytes that begin with the gzip
magic are read as another part of the stream, so damage there refuses the whole
archive.

Extraction writes stored XAR files and expanded members from raw or
gzip-compressed odc cpio into a new output directory. When you set
`--output-root`, its parent must already exist. pbzx payloads stay undecoded.

## Extract duplicate XAR paths separately

Two TOC records can have the same name and different contents. For
example, an uncompressed package can store `dup.txt` twice, with one
six-byte range and one seven-byte range. Coverage can be `complete`
even though extracting both records together fails with a path collision.

```sh
rea inspect-artifact ./sample.pkg --detail complete --json
```

Find both occurrences whose `logical_path` is `dup.txt` in the inventory.
Use `source_location.offset` and `source_location.length` to distinguish
the stored ranges. Set `first_id` and `second_id` to the corresponding
`occurrence_id` values and choose two new output directories.

```sh
rea extract-artifact ./sample.pkg --occurrence-id "$first_id" --output-root "$PWD/first" --json
rea extract-artifact ./sample.pkg --occurrence-id "$second_id" --output-root "$PWD/second" --json
```

Each output contains its own `dup.txt`, so you can compare the two
records without assigning either one precedence.

## Delivery

`inspect_artifact` follows the shared
[agent result budget and delivery rules](reference/limits-and-recovery.md#agent-result-budget).
On the CLI, `--detail summary` requires `--evidence_output PATH`.

## Bounded work and retained facts

These are resource policies, not format maxima. The compressed TOC is limited
to 16 MiB and the uncompressed TOC XML to 64 MiB. A TOC may declare at most
4,096 files. When `artifact_limits.expanded_bytes` is omitted, one decoded
`Scripts` or `Payload` cpio archive defaults to 64 MiB, with 4,096 retained
cpio members and 4 MiB of expanded cpio logical path bytes across the package;
`Distribution` and `PackageInfo` metadata decoding defaults to 1 MiB per
document, 4 MiB total across the package, 4,096 retained metadata records, and
65,536 XML nodes per document. Each package, listed bundle and `install_scripts`
entry is one record. Every `Distribution` and `PackageInfo` read
(including repeated or aliased stored heap ranges) is charged against the
shared `artifact_limits.expanded_bytes` budget alongside zlib XAR members and
`Scripts`/`Payload` expansion. Setting `artifact_limits.expanded_bytes` raises
both the per-archive cpio byte allowance and the per-document and package-wide
installer metadata byte allowances to that budget, and scales the package-wide
cpio member allowance (1 member per 16 KiB, minimum 4,096), expanded cpio path
byte allowance (1 byte per 16 bytes, minimum 4 MiB), metadata record allowance
(1 record per 1,024 bytes, minimum 4,096), and XML node allowance (16 nodes per
record) so larger valid installers can be retried. A TOC extracted-size above
the named allowance for that member is refused without inflating. A decoded
length that disagrees with the TOC is `extracted-size-mismatch`. Extraction
stream-decodes gzip/zlib XAR members with `artifact_limits.expanded_bytes` (the
same expansion budget as ZIP/Bun/Deno/Godot). Every component
`Scripts`/`Payload` is expanded until that budget is exhausted; remaining
component archives are named and coverage is unknown. Member streams use 64 KiB
chunks. Parsed facts are cached for one reader. Close joins active member
pipelines before releasing the descriptor.

Prefer a retained summary when only a few facts are needed:

```sh
rea inspect-artifact installer.pkg --detail summary \
  --evidence_output installer.evidence.json --json
rea extract-artifact installer.pkg --json
```

With MCP, `inspect_artifact` with `detail: "summary"` retains the complete
Evidence. Coverage and limitations remain attached.

## Verification scope

Synthetic XAR fixtures cover a product archive, a component package, a signed
TOC with an embedded certificate, a pbzx payload stub, truncated headers, TOC
lengths past EOF, inflate failures, heap ranges past the heap, garbage cpio
headers, and an oversize TOC file count. Compiled CLI and MCP tests inspect
and extract the product-archive fixture. `inspect-artifact --json` was also
run against the public MacPorts 2.10.5 Sequoia installer
(`https://github.com/macports/macports-base/releases/download/v2.10.5/MacPorts-2.10.5-15-Sequoia.pkg`,
SHA-256 `574662c46ae07dc06f5b1bc7fd517c9729163cc3c4a91027a011f794dc46d65c`):
product archive, gzip cpio Payload and Scripts, Bom by size, CMS signature
named and not verified. No Apple `pkgbuild` / `productbuild` package was
produced on this host. XAR signatures are not verified. pbzx/xz payloads and
Bom files are not decoded. Installer JavaScript is never evaluated.
