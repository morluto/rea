# Godot PCK archives

`inspect-artifact` and `extract-artifact` read ordinary Godot PCK formats 1, 2, 3
and 4 without running the game or requiring Godot. Official Godot 4.4.1, 4.6.1
and 4.7.1 produced formats 2, 3 and 4 respectively in verification; other engine
releases have not been verified. Format 1 compatibility follows the
[Godot 3.5 loader](https://github.com/godotengine/godot/blob/3.5/core/io/file_access_pack.cpp#L201-L242)
and [exporter](https://github.com/godotengine/godot/blob/3.5/editor/editor_export.cpp#L1094-L1164)
layout and is covered by synthetic standalone and embedded fixtures; an actual
Godot 3 export has not been exercised.

Format 1 uses an 84-byte header, no pack or member flags, and absolute member
offsets in the complete source file, including an embedded executable carrier.
Its reported flags and file base are zero because those fields are absent.
Zero-offset removal records remain unsupported; REA does not apply patches.
A `GDPC` file cut short inside its fixed header (84 bytes for format 1, 96 for
format 2 and 104 for formats 3 and 4) is reported as a truncated target failure
with `details.field: "header"`, `details.offset`, `details.available_bytes` and
`details.required_bytes`, not as a malformed pack. A file that ends inside the
four-byte `GDPC` magic is reported the same way with the 84-byte format 1
requirement, because no format version byte is available.

Formats 3 and 4 can have a complete header but stop before the declared
directory. For example, a 104-byte pack with directory offset 128 reports
`failure_kind: "truncated"`, `field: "directory"`, `available_bytes: 104`
and `required_bytes: 128` in `details`. The required size reaches only the
start of the directory. Obtain the complete pack before retrying. A directory
offset outside the supported integer range is reported as `malformed`.

Inspection retains the original header and directory facts, including engine
version, flags, declared file count, source paths, offsets and declared MD5.
For a member declared as `res://scenes/main.gd`, the occurrence's
`source_path` retains that exact declaration while `logical_path` is
`scenes/main.gd`, the relative path used for lookup and extraction.
Observed plaintext bytes receive content-addressed SHA-256 identities. MD5 is a
container integrity claim, separate from the observed SHA-256. A mismatch fails
by default; `--integrity-policy record-and-continue` retains the observed bytes
and an explicit untrusted contradiction. An all-zero MD5 is an unknown claim,
not a verified digest.

For a readable plaintext member, check `format_metadata.md5_status`
before interpreting `hash_status: "verified"`. For example, inspect two
format 1 packs containing the same four bytes in `res://main.txt`. One
directory entry carries the matching MD5 and the other carries 16 zero
bytes.

| Member field                 | Matching MD5 | Zero-filled MD5 |
| ---------------------------- | ------------ | --------------- |
| `hash_status`                | `verified`   | `verified`      |
| `format_metadata.md5_status` | `declared`   | `all-zero`      |
| `declared_integrity`         | MD5 claim    | absent          |

Both inventories can have complete coverage. If the stored member MD5
is the only difference, `compare-artifacts` reports a content change
on the root and counts `main.txt` as unchanged. Consult the member's
limitations to see which pack supplied no integrity claim.

Godot's exporter aligns members to 16 bytes, so a zero gap of up to 15 bytes
that ends on such a boundary is padding. `PCKPacker` aligns them to 32 bytes by
default. When every member and the end of the member data are on 32-byte
boundaries, REA accepts zero gaps of up to 31 bytes. A pack written with a
larger `alignment` argument still reports its longer gaps.

When a pack reports unaccounted bytes, check the entire alignment gap.
For example, suppose a format 2 directory ends just before offset 149
and the only member starts at 160. If all 11 intervening bytes are zero,
REA accepts the gap as padding. Set only byte 159 to a nonzero value
and `rea inspect-artifact game.pck --detail complete --json` reports
11 unaccounted bytes starting at 149. The limitation gives the size
and start of the gap, even when its first ten bytes are zero.

Godot writes zeros to the 16 reserved words at the end of the pack header.
When a readable pack stores anything else there, coverage is `unknown` and a
limitation gives the nonzero byte count and the first offset. Members stay
listed and extractable.

Artifact comparison pairs members by `logical_path`, the stored path without
`res://` and any redundant leading `/` or `./` segments after it, and compares
their bytes and occurrence facts. It does not compare
`godot-pck-entry` metadata. Godot 4.3
[stores `res://` paths](https://github.com/godotengine/godot/blob/77dcf97d82cbfe4e4615475fa52ca03da645dbd8/editor/export/editor_export_platform.cpp#L228)
and [keys members by them](https://github.com/godotengine/godot/blob/77dcf97d82cbfe4e4615475fa52ca03da645dbd8/core/io/file_access_pack.cpp#L50-L52).
Godot 4.4.1
[stores paths without the prefix](https://github.com/godotengine/godot/blob/49a5bc7b616bd04689a2c89e89bda41f50241464/editor/export/editor_export_platform.cpp#L257-L260)
and [removes it before keying](https://github.com/godotengine/godot/blob/49a5bc7b616bd04689a2c89e89bda41f50241464/core/io/file_access_pack.cpp#L48-L50).
Each version finds `res://scenes/main.gd` in its own export, but comparing the
stored `source_path` would mark every member changed between such exports.
`logical_path` names the member Godot's lookup finds, except in two cases.
REA normalizes Unicode to NFC, so a member renamed only between Unicode forms
compares unchanged, although Godot treats it as another path. Godot reads `\`
as `/` and REA keeps it literal, so a member spelled with backslashes compares
as removed and added. Directory order and offsets are layout. For stored
members, the encryption flag is the occurrence's `encrypted` field. A
member whose encryption changes compares `unknown` in `metadata` and
`availability`: the change is known, but REA does not read encrypted bytes,
so whether the script changed is unknown. Godot's exporter
[stores the MD5 of a member's original bytes](https://github.com/godotengine/godot/blob/a13da4feb8d8aefc283c3763d33a2f170a18d541/editor/export/editor_export_platform.cpp#L465-L468),
as the 4.3 and 4.4.1 exporters do, so the declared MD5 does not depend on the
encryption IV. Encrypted members whose declared MD5s differ therefore also
compare `unknown` in `metadata` and `availability`: the MD5s declare
different scripts, but REA cannot verify them, and equal MD5s add nothing for
the same reason. An encrypted member with an MD5 on only one side, including
an all-zero MD5 that records no claim, stays `unknown` in `metadata` and
`availability`: the claim's presence differs, and one claim does not prove
the script changed.

The delta flag is not compared either. A [delta member](#read-a-delta-patch-entry)
compares by its stored delta, so a patch that stores a whole file and a patch
that stores a delta for the same file compare as changed. Check the member's
limitations on each side before you read that as a different file.

## Extract names that normalize to one path

A single pack can contain two spellings of `res://café.txt`. One stores
`é` as U+00E9 and the other stores U+0065 followed by U+0301. Inventory
retains both occurrences with the same `logical_path` of `café.txt`.
Extracting them together fails with a path collision.

Run `rea inspect-artifact ./game.pck --detail complete --json` and find
both occurrences in the inventory. Check `format_metadata.source_path`
and `format_metadata.index` to distinguish them even if your terminal
displays the names identically. Set `first_id` and `second_id` to the
respective `occurrence_id` values and use two new directories:

```sh
rea extract-artifact ./game.pck --occurrence-id "$first_id" --output-root "$PWD/first" --json
rea extract-artifact ./game.pck --occurrence-id "$second_id" --output-root "$PWD/second" --json
```

## CLI

Start with a compact summary and keep the complete Evidence bundle:

```sh
rea inspect-artifact /artifacts/game.pck --detail summary \
  --evidence_output /evidence/game.json --json
rea extract-artifact /artifacts/game.pck --json
```

Summary delivery requires `--evidence_output` and never overwrites that file.
The response contains `summary` Evidence and an `evidence_bundle` receipt.

## Delivery

`inspect_artifact` and `extract_artifact` use the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget)
when `detail` is omitted. Complete Evidence that fits the budget appears inline.

On the CLI, an over-budget result includes `delivery` facts. When
`delivery.next` is present, use it to page saved Evidence. Use
`delivery.rerun` when it supplies recovery options. For an inspection,
`--evidence_output PATH` saves a complete bundle or `--detail complete`
prints the complete record inline. Repeating an extraction creates another
output directory.

An MCP session that retains Evidence and offers `inspect_analysis_view`
returns an over-budget record's summary in `summary`. Follow `delivery.next`
to page the complete record. Use `summary.normalized_result.parent_evidence_id`
with the `inventory` view for inspection or `artifact-extraction` for the
written-file list. The extraction view supports exact path, glob, and
artifact ID.

If the summary exceeds the budget or cannot be retained, MCP returns
`resource_constraint`. Follow `details.reported_limits.agent_budget.next`
to page the retained complete record. Other MCP sessions return complete
Evidence within the transport limit. Setting `detail: "complete"` requests
complete inline Evidence within that same limit. Successfully extracted
files remain available regardless of delivery.

Without an explicit output root, extraction creates a new temporary directory
and returns its path. It rejects unsafe paths and verifies container identity
before creating output.

The same CLI commands locate a PCK at the beginning of a file or through its
12-byte EOF trailer in an executable carrier. They do not scan arbitrary
payloads or discover packs behind additional trailing signatures. The root
content SHA-256 covers the whole carrier, and the root node's content `format`
remains native (for example `pe` or `elf`). The PCK role is recorded as
`manifest.root_format`, the root occurrence's `artifact_format` and the Evidence
subject format `godot-pck`, with the exact pack bounds in the occurrence's
`format_metadata`.
An EOF marker is only a candidate: an invalid size or a pointed-to location
without a `GDPC` header leaves native classification in place. Once the
trailer points to a pack header, malformed or unsupported PCK content remains
an error. This recognition boundary follows the Godot loader at pinned source
revision [06d1e7a](https://github.com/godotengine/godot/blob/06d1e7a34ccde4029eed53d018cfde77dfe771d5/core/io/file_access_pack.cpp#L2099-L2146).
Ordinary native `open_binary` detection remains unchanged.

## MCP and selected facts

For a standalone pack, call `open_binary` with its absolute path, then
`inspect_artifact` with `{"detail":"summary"}`. The complete inspection and its
nested inventory stay in the session. Use the summary's
`normalized_result.parent_evidence_id` as the source of subsequent views:

```json
{
  "name": "inspect_analysis_view",
  "arguments": {
    "source": {
      "kind": "retained-evidence",
      "evidence_id": "<parent_evidence_id>"
    },
    "view": {
      "kind": "inventory",
      "collection": "occurrences",
      "logical_paths": ["scripts/main.gd", "project.binary"],
      "fields": [
        "logical_path",
        "declared_integrity",
        "hash_status",
        "format_metadata"
      ],
      "offset": 0,
      "limit": 32
    }
  }
}
```

Occurrences retain `occurrence_id`, `artifact_id` and `parent_occurrence_id`
even when `fields` is empty. Batch occurrence IDs with `occurrence_ids`, or
join returned content IDs to `collection: "nodes"`, `artifact_ids: [...]` and
`fields: ["sha256", "size"]`. Filters intersect; an omitted filter selects all
available rows and an empty array selects none. Pagination follows the filtered
canonical order. Multiple occurrences may share one content ID.

Views reuse authenticated immutable inventory facts and lazy lookup indexes;
they do not reopen the source. These are historical observations, including
after the source changes or disappears. Close the target with `close_binary`
when finished. To read an exported bundle through the CLI, select its complete
inspection record as `source: {kind: "inline", evidence: ...}` in a JSON request
file for `rea inspect-analysis-view request.json --json`.

## Coverage and limits

PCK summaries expose root format metadata, available graph counts,
`available_hash_status_counts`, and `source_coverage`. Inventory pages preserve
producer coverage alongside page coverage. `source_complete` means all declared
retained graph rows are available; it does not establish that an encrypted or
otherwise unknown directory was examined. Missing matches in unknown coverage
are not evidence of absence.

Encrypted directories retain their header and declared file count with unknown
entry coverage. Individually encrypted members retain directory metadata with
unknown content identity; REA does not decrypt them. Sparse bundles likewise
retain header facts with unknown member coverage. For formats 2–4,
flagged patch removal records are omitted from the stored-file inventory.
The reader reports their count and unknown coverage, and keeps the ordinary
members available. Extraction refuses an
unreadable directory or encrypted member. This capability does not recover
keys, decode Godot resources, decompile GDScript bytecode, analyze signals,
apply patch/removal entries or execute targets.

### Distinguish an empty file from a patch removal

Suppose a format 3 pack declares two entries, `ok.txt` and a zero-length
`other.txt`. Both cases below report `directory_status: "available"` and
`declared_file_count: 2` on the root. Check the child paths and coverage
before interpreting the extracted tree.

| Flags on `other.txt` | Container coverage | Files written by `extract-artifact` |
| -------------------- | ------------------ | ----------------------------------- |
| `0`                  | `complete`         | `ok.txt` and an empty `other.txt`   |
| `2` (removal)        | `unknown`          | Only `ok.txt`                       |

In the second case, extraction succeeds even though the inventory omits
the removal record. Check `limitations` for the removal count. To determine
which files remain after applying the patch, consult the base pack and
patch directory together.

### Read a delta patch entry

Godot 4.6 and later can export a patch pack that stores some files as
[deltas](https://github.com/godotengine/godot/blob/4.7.1-stable/editor/export/editor_export_platform.cpp#L485-L542)
against the packs exported before it. Such a member has bit `4` set in
`format_metadata.flags` and a limitation that says so, and the root reports how
many there are. Its size, digests and extracted bytes describe the stored
delta, which starts with `GDDL`, and not the finished file. REA does not apply
deltas. Godot applies them in load order, so the previous version of the file
comes from the base pack and every earlier patch. Synthetic packs cover this;
an actual delta export has not been exercised.

### Resource limits

Readable logical member bytes, including repeated physical ranges, share the ZIP
archive expansion policy by default: at most the larger of 256 MiB or 500 times the PCK's
encoded byte span. Embedded carrier bytes do not enlarge that budget. The full
directory is checked before any member is yielded, hashed or extracted. Encrypted
members are not read and do not consume this plaintext-work allowance. Small
bounded aliases remain valid. This is a processing/output resource bound, separate
from the directory metadata retention budget and format validity.

Directory retention defaults to 64 MiB of encoded metadata. Select
`artifact_limits.godot.directory_bytes` to change it; path/source facts reserve
worst-case JSON expansion before declared path bytes are read, and the reader
then charges actual retained metadata. A preallocation `required_value` is the
allowance needed by that admission check, not a measurement of final output size.
Select `artifact_limits.expanded_bytes` independently to change aggregate
plaintext work, including repeated readable logical occurrences. Both controls
apply to inspection and extraction, before any member is yielded.

For example:

```sh
rea inspect-artifact ./game.pck --artifact-limits '{"godot":{"directory_bytes":134217728},"expanded_bytes":1073741824}' --json
```

MCP uses the same object under `artifact_limits` on `inspect_artifact` or
`extract_artifact`. A refusal reports the exact `reader_limit` parameter,
effective value, unit, supported range and required value when known. Raise the
named admission and retry the same complete PCK on the next call; no REA restart
is needed. Summary or page size does not change producer admission. Omitted
policy selections stay omitted in Evidence parameters; a selected object records
the accepted selection and `effective_limits`, conditional on which readers are
encountered. Raising these policies does not admit malformed offsets, unsupported
flags, unsafe extraction paths or unavailable encrypted contents.
