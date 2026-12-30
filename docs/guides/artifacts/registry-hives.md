# Windows registry hives

`inspect-artifact` and `extract-artifact` read one primary Windows registry hive
offline, such as `SOFTWARE`, `SYSTEM` or `NTUSER.DAT`. REA reads the base block,
then walks each hive bin and the framing of the cells inside it. A hive bin is a
member that can be hashed and extracted. Keys, values and security descriptors
are not decoded, and nothing from the registry is loaded or executed.

```bash
rea inspect-artifact SOFTWARE --detail complete --json
rea extract-artifact SOFTWARE --output-root /absolute/new/directory --json
```

## Detection

A hive is recognized by the `regf` signature at the start of the file, major
version 1, file type 0 (a primary hive) and at least one 4096-byte base block.
Transaction logs (`.LOG1`, `.LOG2`) and `.regtrans-ms` files share the signature
but have another file type, so they are not claimed as hives.

## What the root reports

The root's `format_metadata` (`kind: "regf-hive"`) gives:

- The version, the file format, the embedded file name and the last written time
  (`last_written_filetime` as stored, `last_written` as an ISO time when it fits
  and is not zero).
- The primary and secondary sequence numbers and whether they match.
- The stored base block checksum, the checksum REA computed and whether they
  match.
- The root cell offset and the declared size of the hive bins.
- Counts of hive bins, cells, allocated cells and free cells, and `traversal`,
  which is `walked`, `stopped` or `budget_exhausted`.
- `diagnostics`, each with a `kind`, a file `offset` and a `detail`. At most 64
  are kept, and `diagnostics_omitted` counts the rest.

## Members

Each hive bin is a member named `bins/<index>.hbin` that holds the whole bin,
header included. Its `format_metadata` (`kind: "regf-hive-bin"`) gives its file
offset, size, the offset the bin records for itself, the number of allocated and
free cells, their byte totals, and `cells_examined`. When the walk of a bin's
cells stopped, `stopped_at` is the file offset where it did.

## Limits

At most `artifact_limits.regf_hive.bin_count` hive bins are walked and listed.
The default is the artifact member count (100,000). A hive with more bins is
reported as `stopped` with `bin_limit_reached`; raise the limit to list the
rest.

## Diagnostics

A dirty hive and a checksum mismatch are reported and the bins are still walked.
Neither do trailing bytes that are all zero. These do not change
`coverage.status`.

| Kind                     | Meaning                                                                         |
| ------------------------ | ------------------------------------------------------------------------------- |
| `dirty`                  | The sequence numbers differ. Transaction logs may hold newer data.              |
| `checksum_mismatch`      | The stored base block checksum differs from the computed one.                   |
| `root_cell_outside_bins` | The root cell offset is past the declared hive bins.                            |
| `unsupported_version`    | The major version is not 1, so bins are not walked.                             |
| `bins_size_unaligned`    | The declared bins size is not a multiple of 4096.                               |
| `bins_past_end`          | The declared bins run past the end of the file.                                 |
| `trailing_bytes`         | Bytes after the declared bins hold data, or could not all be read.              |
| `trailing_zero_bytes`    | Every byte after the declared bins is zero.                                     |
| `bad_bin_signature`      | A bin does not start with `hbin`. Later bins are not walked.                    |
| `bad_bin_size`           | A bin size is not a whole number of pages that fits. Later bins are not walked. |
| `bin_offset_mismatch`    | A bin records an offset other than its own. Later bins are not walked.          |
| `bad_cell_size`          | A cell size is zero or not a multiple of 8. That bin is not walked further.     |
| `cell_past_bin`          | A cell ends past its bin. That bin is not walked further.                       |
| `read_budget_exhausted`  | The `artifact_limits.expanded_bytes` allowance ran out.                         |
| `bin_limit_reached`      | The `artifact_limits.regf_hive.bin_count` limit stopped the walk.               |

REA stops walking when a bin's header makes the next bin boundary untrustworthy.
A bad cell inside a bin does not move the next bin boundary, so later bins are
still listed.

## Coverage

Coverage is `complete` when the whole declared range was walked with no
framing problem. It is `unknown`, with a limitation naming the file offset, when
a diagnostic other than `dirty`, `checksum_mismatch`, `root_cell_outside_bins` or
`trailing_zero_bytes`
was raised.

## Not covered

Key nodes, values, security descriptors, subkey lists, transaction log replay
and ShellBags are not read. A dirty hive is described as written. The data in
its logs is not applied.
