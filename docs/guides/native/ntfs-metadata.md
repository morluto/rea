# Acquired NTFS metadata and change journals

Use offline acquisitions of the logical `$MFT` stream and `$UsnJrnl:$J`
stream from the same volume. REA reads the selected files without mounting a
volume, following data runs, querying Windows, or replaying journal operations.
Pairing the acquisitions is the caller's responsibility.

```bash
rea inspect-artifact ./MFT --json
rea inspect-ntfs-journal ./MFT ./UsnJrnl-J --max-rows 50 --json
```

Recognition of an MFT stream reads its leading `FILE` magic and record header.
A whole file of one to three bytes that matches the start of that magic is
recognized as `ntfs-mft`; `inspect-artifact` reports it as truncated, with the
available length and the 42-byte record header it requires. The same prefix in
a longer file does not establish the format.

MCP accepts absolute local paths:

```json
{
  "name": "inspect_ntfs_journal",
  "arguments": {
    "mft_path": "/artifacts/MFT",
    "journal_path": "/artifacts/UsnJrnl-J",
    "max_rows": 50
  }
}
```

The paired workflow reads each acquisition into memory up to `max_file_bytes` (64 MiB by default; CLI `--max-file-bytes`). A larger acquisition, including one retained from an earlier call, is refused with `details.limit` naming `max_file_bytes`. Its Evidence records
both paths, lengths and SHA-256 digests. Keep the acquisitions and compare both
digests between pages. Offsets refer to those original files, whose bytes remain
unchanged; sector fixups are restored only in a scratch record before attribute
interpretation.

`mftMetadata` reports aggregate inventory and fixup coverage, and at most 32
record details when requested with `mft_record_limit` / `--mft-record-limit`
(default 0, inventory counts only). Names retain their individual parent references, namespaces,
FILETIMEs, sizes and flags; several names are not collapsed into a path. Undefined
FILE record flag bits stay in each record's `flags.unknownMask`, add a limitation,
and leave coverage `unknown`. Standard
information timestamps stay separate from filename timestamps. All 64-bit times
and sizes use decimal strings. Resident attributes retain value spans;
nonresident attributes retain sizes, VCN ranges and validated packed mapping
pairs, including sparse and fragmented runs. Attribute-list entries retain full
references and IDs.

For a selected base record with attribute lists, `attributeListResolution`
checks references inside the same acquired MFT. A link requires the exact
record/sequence identity, verified fixups, matching base reference, and matching
attribute type, name, ID and lowest VCN. `linkedAttributes` and
`linkedFileNames` carry additional extension facts with original source offsets;
local physical-record attributes stay separate. Global counts and
`fileNameCoverage` describe physical-record walks, without double-counting
linked facts.

Each detail page shares a budget of 32 additional decoded records (at most
2 MiB of source record bytes), and each base record delivers at most 32 reference
results. This bounds decoding and delivery, not total process memory.

- `references` identifies source list entries and reports resolved attribute
  offsets, ambiguity counts, or concrete unresolved reasons.
- `knownEntryCount` counts entries discovered in available resident lists.
  `omittedKnownEntries` counts their undelivered results. Unreadable lists or
  omitted references may hide further entries; these are not whole-file totals.
- `unreadListAttributeOffsets` marks list values unavailable from the acquired
  records. Zero known entries does not prove an empty list when this is nonempty.
- `incompleteRecordIndices` preserves partial local walks. A valid referenced
  prefix can remain available while overall link coverage is incomplete.

List graphs are visited by source identity, including cycles. Reused sequences,
contradictory headers, wrong base ownership and ambiguous attributes remain
unresolved. If an additional-record budget is exhausted, reduce the detail page
size or inspect the referenced slot directly with `mft_record_start`. Original
list entries remain in attribute metadata when reference results are omitted.
Nonresident list values and file contents require data outside the supplied MFT
and remain unavailable here.

Journal rows follow acquisition order. V2 records use full 64-bit MFT references,
including sequence numbers. Reused, inconsistent and unverifiable identities
remain unresolved. V3 and V4 contain opaque 128-bit IDs, represented losslessly
as unsigned little-endian decimal values with `referenceBytes: 16`; they are not
joined to 64-bit MFT identities. V4 records carry no timestamp or name, so those
fields are `null`. Their inline extent sample contains at most 16 entries, with
source offsets, exact signed values, total and omitted counts, and
`remainingExtents` for the recorded continuation state.

### Check the sequence number on a V2 event

Suppose the acquired MFT contains a verified record at slot 0 with
sequence number 2. Run `rea inspect-ntfs-journal MFT UsnJrnl-J --json`
and compare the following V2 references in `rows[].event`.

| `fileReference` (decimal text) | Slot | Sequence | `mft.file.kind` |
| ------------------------------ | ---- | -------- | --------------- |
| `"281474976710656"`            | 0    | 1        | `unresolved`    |
| `"562949953421312"`            | 0    | 2        | `matched`       |

The second event links to `mft.file.record.index: 0` even with the
default MFT detail limit of zero. Increasing that limit exposes record
details but cannot resolve the first event's sequence mismatch. Keep
the full reference when joining rows to avoid assigning an earlier
event to a later occupant of the slot.

### Locate a fixup mismatch beyond the first 32 headers

The root `format_metadata` in `inspect-artifact MFT --detail complete --json`
counts fixup mismatches across the stream. For example, take 33 records
of 1024 bytes each with a bad first sector trailer only in the last record.
The inventory reports `fixup_mismatch_count: 1`, yet all 32 retained
headers have `fixups.mismatchSector: null`. The next header index is 32.

If you also have the matching journal, use that index in the paired
workflow. For a 16-byte journal, start at its end to skip the journal rows.

```sh
rea inspect-ntfs-journal ./MFT ./UsnJrnl-J --start-file-offset 16 --mft-record-start 32 --mft-record-limit 1 --json
```

Here `mftMetadata.record_headers[0]` has `index: 32`, `fileOffset: 32768`
and `fixups.mismatchSector: 0`. Zero identifies the first sector.
`extentValid: true` describes the record bounds and can coexist with
the failed fixup and incomplete attribute coverage.

### Page the journal and MFT independently

Follow `nextFileOffset` with MCP `start_file_offset` or CLI `--start-file-offset`.
Decoding starts at that byte offset without examining preceding bytes.
Coverage rows count toward `--max-rows`, so a page can contain no events
and still have a continuation. For example, with 16 bytes of zero padding
before a V2 record and `--max-rows 1`, the first page contains only a
padding row. Pass `--start-file-offset 16` from `nextFileOffset` to read
the event, even if its USN is 1234.

When `mftMetadata.next_record_header_index` is 0, check the detail limit
before repeating the request. With the default limit of zero, a one-record
MFT can return `record_headers: []` and a next index of 0 even after the last
journal event. Reusing that index alone returns the same empty page.

For example, if the journal is 64 bytes long, request the first MFT record
without replaying the event.

```sh
rea inspect-ntfs-journal ./MFT ./UsnJrnl-J --start-file-offset 64 --mft-record-start 0 --mft-record-limit 1 --json
```

For another MFT detail page, select a limit from 1 to 32 and pass
`mftMetadata.next_record_header_index` as MCP
`mft_record_start` or CLI `--mft-record-start`. MFT pages and journal pages are
independent. Use the journal byte length as its starting offset when only MFT
details are needed. A `null` continuation means that view has no further page.

Padding, unsupported versions, malformed records and truncation remain coverage
rows. A bad record with a valid declared length can be skipped; a length that
cannot locate the next record stops journal decoding. In that case
`nextFileOffset` is `null` even if unread bytes remain. Check the final
coverage row before concluding that decoding reached the end of the file.
`historyCompleteness`
remains `unknown`: supplied bytes alone cannot establish missing captures,
wrap, absent rename partners or a complete activity history. Multiple reasons,
rename rows and parent changes remain distinct source facts.

Verification covers synthesized paired acquisitions,
[unmodified Windows 11 MFT records through the packaged Linux CLI](../../verification/ntfs-metadata-2026-11-11.md),
and [paired V2 streams from a public NTFS volume fixture checked against an independent parser](../../verification/ntfs-metadata-2026-11-11.md#paired-volume-fixture-verification)
through CLI/MCP on Linux. The fixture's original acquisition provenance, real
V3/V4 captures and Windows-host execution remain unverified. Nonresident payload
recovery is outside implemented scope. Real extension-record captures remain
unverified.

Format references: [Microsoft USN V3](https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ns-winioctl-usn_record_v3),
[USN V4](https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ns-winioctl-usn_record_v4),
and [Linux NTFS on-disk definitions](https://github.com/torvalds/linux/blob/master/fs/ntfs3/ntfs.h).
