# Android boot and vendor_boot images

`inspect-artifact` and `extract-artifact` recognize `ANDROID!` boot images
(header versions 0 through 4) and `VNDRBOOT` vendor_boot images (header
versions 3 and 4) regardless of filename. They read local stored bytes
without booting, executing, decompressing, or modifying the image.

The same header facts and artifact reader serve CLI and MCP. The root is an
archive with unknown executable architecture. `ANDROID!` covers boot,
init_boot, and recovery images; the header does not record which role the
file had.

## Header facts

Versions 0 through 2 store a page size from 2048 through 65536, a power of
two. The header occupies the first page. Kernel, ramdisk, and second stage
follow, each padded up to the next page. Version 1 adds a recovery DTBO at
a page-aligned file offset. Version 2 adds a DTB after that offset. The
32-byte header digest is recorded and not checked.

Versions 3 and 4 use a fixed 4096-byte page. The kernel and ramdisk follow
the header page. Version 4 can append a signature. That signature is a
stored range with a size. It is not verified.

Vendor_boot versions 3 and 4 record the kernel, ramdisk, and tags load
addresses, the board name, a 2048-byte command line, the vendor ramdisk,
and a DTB. Version 3 exposes one `vendor_ramdisk` child when that section
is non-empty. Version 4 exposes each ramdisk table entry as
`vendor_ramdisk/<name>`, then the DTB, then bootconfig. The table itself
is not a child. Each entry is at least the 108-byte v4 structure: size,
offset, type, a 32-byte name, and 16 board-id words. A larger
`entry_size` keeps those fields and leaves the trailing bytes undecoded.
Entry names that are empty, `.`, `..`, or contain `/` become
`ramdisk-<index>`. A name that repeats after Unicode normalization gains
`-<index>`. If that name is already used, the suffix gains another number
until the path is unique.

When different vendor_boot v4 names normalize to the same path, compare
the children's `format_metadata.name_bytes_hex`. For example, two names can start with
`c3 a9` (é) and `65 cc 81` (e plus a combining acute accent), each padded
with zeros to 32 bytes. In either order the first fragment gets
`vendor_ramdisk/é` and the second gets `vendor_ramdisk/é-1`. The suffix
identifies the collision in this table. The raw field tells you
which spelling that entry used.

Entries with identical stored names share the same `name_bytes_hex`.
Within one image, use `format_metadata.index` to match a child to its
table row and `source_location.offset` and `source_location.length` to
match its stored fragment range. The index and generated path follow
the order of that image's entries.

OS version and security patch level are decoded from the packed `os_version`
word. A month outside 1 through 12 leaves the patch level null and keeps
the raw word. Vendor_boot has no OS version field.

Command line, board name, and vendor ramdisk names are target-derived and
untrusted. Versions 0 through 2 concatenate `cmdline` and `extra_cmdline`
with no separator. Versions 3 and 4 store one combined command line.
Invalid UTF-8 stays null and the raw field bytes are kept as hex.

## Children

Non-empty components become children:

| Path                    | Role                             |
| ----------------------- | -------------------------------- |
| `kernel`                | kernel                           |
| `ramdisk`               | ramdisk                          |
| `second`                | second stage                     |
| `recovery_dtbo`         | recovery DTBO                    |
| `dtb`                   | devicetree blob                  |
| `vendor_ramdisk`        | version 3 vendor ramdisk section |
| `vendor_ramdisk/<name>` | version 4 ramdisk table entry    |
| `bootconfig`            | bootconfig                       |
| `signature`             | version 4 boot signature         |

The header and the version 4 ramdisk table are read as metadata, not
children. Every other declared range of the image layout must be a child for
coverage to be `complete`. A vendor ramdisk section that the version 4 table
entries do not cover, or bytes between the sequential layout and a version 1
or 2 `recovery_dtbo`, leave coverage `unknown` with a limitation naming them.

A child whose first bytes match gzip (`1f 8b`), an lz4 frame (`04 22 4d 18`),
legacy lz4 (`02 21 4c 18`), or zstd (`28 b5 2f fd`) records that compression.
Other prefixes stay unknown, which does not prove the bytes are uncompressed.
Nothing in this reader decompresses a payload. A kernel that starts with the
ELF magic is classified as `elf` by the existing content check. A `dtb` child
stays a file; extract it and run `inspect-devicetree` on the extracted file.

### Locate a ramdisk when the kernel is empty

In a version 3 or 4 `ANDROID!` image, a zero-length kernel occupies no
pages. The ramdisk can start at offset 4096, immediately after the header
page. Even a one-byte kernel moves the ramdisk to offset 8192.

Run `rea inspect-artifact boot.img --detail complete --json` and find the
`ramdisk` occurrence in the inventory. Use its `source_location.offset`
and `source_location.length` to locate the stored bytes. A four-byte
ramdisk at offset 4096 can be the only child in a complete inventory.
The absence of a `kernel` child alone establishes neither a truncated
capture nor the partition the image came from.

## AVB footer

The reader checks the final 64 bytes for an `AVBf` footer when those bytes
begin at or after the end of the last declared image component, even if they
start before the page-rounded image end. A matching footer records its version,
original image size, and vbmeta offset and size. Major version 1 is supported,
including a higher minor version such as 1.3. A footer with a higher major
version, such as 2.0, is malformed: a limitation names the unsupported version
(`AVB footer version 2.0 is not supported`), while `avb_footer_present` stays
false and the other footer facts stay null. The footer and the embedded
vbmeta remain unverified metadata; this reader does not decode that vbmeta.
A standalone `vbmeta.img` is a separate `AVB0` image. See
[Android Verified Boot vbmeta images](guides/firmware/android-vbmeta.md).
If no footer is recognized, the reader reports undecoded
trailing bytes beyond the page-rounded image end. A vbmeta range that overlaps
the header, a component, the original image or the footer is malformed.

Check the footer's original image size even if vbmeta clears every child.
For example, take a version 0 image with a 4096-byte page, a 64-byte kernel
and no other components. The kernel ends at offset 4160. If the footer
declares an original image size of 8192, a 16-byte vbmeta range at offset
8192 fits before a footer at 8208. Moving vbmeta back one byte to 8191
overlaps the original image in the padding. `inspect-artifact --json`
then refuses the image with `details.field: "avb_overlap"` and
`failure_kind: "malformed"`. There is no partial inventory in this case.

## Bounded work

The reader admits at most 4,096 vendor ramdisk table entries and an entry size
of at most 4,096 bytes. It verifies that the table dimensions agree and the
declared bytes fit in the image before applying those limits and reading the
table. A vendor `header_size` above 1 MiB also exceeds a capacity limit. Unsupported
header revisions, truncated declared components and overlapping ramdisk
entries return `unsupported_target`.

A version 4 vendor ramdisk table can fit in the image even when an entry
extends beyond the ramdisk section. For example, if the only entry declares
1 MiB in an eight-byte section, REA retains the header, `dtb` and `bootconfig`
when present. Check the limitations for a table parsing failure. Coverage is
`unknown` and the inventory omits the ramdisk. If two entries overlap, REA
refuses the image even when one entry also exceeds the section.

Truncated and malformed refusals carry
`details.failure_kind` (`truncated` or `malformed`), `details.format`
(`android-boot-image`) and, when the parser names them, `details.offset` and
`details.field`. Truncated refusals also report `details.available_bytes` and
`details.required_bytes`.

A short header is reported at offset 0 with `field: "header"`. If the entire
file is `ANDROID` or `VNDRBOO`, the reader recognizes the image family but
needs 8 bytes to finish reading the magic. The reported 7 available and 8
required bytes describe that check alone. Once the version is known, the
reader checks the header structure size (1632, 1648 or 1660 bytes
for boot versions 0 through 2, 1580 or 1584 for versions 3 and 4, and 2112 or
2128 for vendor_boot versions 3 and 4).

Components ending past the file are reported at the first byte after the header page with
`field: "components"` and the bytes from there to the file end and to the last
declared component. The page
padding after the last component carries no data and may be absent. These refusals
do not produce an empty successful inventory. Gaps inside a vendor ramdisk
section, or bytes between the sequential layout and a recovery DTBO, are named
in limitations instead of being invented as entries.

```sh
rea inspect-artifact boot.img --detail summary \
  --evidence_output boot.evidence.json --json
rea extract-artifact vendor_boot.img --json
```

With MCP, `inspect_artifact` with `detail: "summary"` retains the complete
Evidence. Use `inspect_analysis_view` and its `parent_evidence_id` for exact
logical paths, batches of occurrence/content IDs, selected fields and pages.

## Verification scope

Source and compiled CLI/MCP tests cover stored component bytes, compression
magics, unsupported revisions, truncation, overlapping ranges, capacity,
cancellation, and cleanup. An independent offline check used AOSP
`mkbootimg.py` and `unpack_bootimg.py` at commit
`d2bb0af5ba6d3198a3e99529c97eda1be0b5a093`: boot versions 0 through 4 and
vendor_boot versions 3 and 4 had component ranges and digests matching their
small inert input files and official unpacked output. Version 4 vendor_boot
extraction also matched those inputs. No device-dumped image, signature
verification, AVB digest verification, or payload decompression was checked.
