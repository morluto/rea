# Ren'Py archives

`inspect-artifact` and `extract-artifact` read Ren'Py `.rpa` archives of versions
2.0 and 3.0 offline. The archive is inventoried as a container, and each packed
file is a member that can be hashed, classified and extracted.

```bash
rea inspect-artifact archive.rpa --detail complete --json
rea extract-artifact archive.rpa --output-root /absolute/new/directory --json
```

Detection reads the header, so the file name does not matter. Version 1.0 keeps
its index in a separate `.rpi` file and is not recognized. Any other `RPA-`
version is recognized and reported as unsupported.

## The index is never executed

A Ren'Py index is a compressed Python pickle, and loading an untrusted pickle in
Python can run code. REA reads the pickle's instructions as data. It accepts only
a dictionary that maps file names to byte ranges, and refuses anything else.

## What is reported

The root's `format_metadata` (`kind: "renpy-archive"`) gives the version, file
count, index offset, stored index size and `index_key`, the value that version
3.0 combines with each offset and length. The key hides the index; it does not
encrypt the files.

Each member's `format_metadata` (`kind: "renpy-archive-entry"`) gives its index,
stored name and segment count.

A member is listed as `unnamed/<index>.bin` when it has an unsafe name such as
`../file` or one with an unpaired surrogate, a name already used (ignoring case
and Unicode composition), or a name that would make one path both a file and a
folder. The same applies to a name with more than 64 parts, a part over 255
bytes or more than 2,048 bytes in all, and to names that would add more than
262,144 folders. The directory is `unnamed-2` and so on when the archive already
uses `unnamed`.

When names spell one folder with different letter case, such as `Images` and
`images`, their members share the spelling that appears first. The stored name
stays in the metadata.

Some indexes split a file over several ranges or keep its first bytes in the
index. These members are listed, but their bytes are not extracted. They have no
`source_location`, because no single range holds the file. `declared_size` is also
absent (`null`) when a range lies outside the archive or the index holds some of
the bytes.

Compiled scripts (`.rpyc`) are extracted as stored. They are not decompiled.

## Coverage

Coverage is `complete` when every member can be read and every byte belongs to
the header, a member, the index, or the `Made with Ren'Py.` marker that Ren'Py
writes before each file. The marker must end at an indexed file range,
including a zero-length range for an empty file. A marker immediately before
the index without such a range leaves coverage `unknown`, with a limitation
giving the unaccounted byte count and first offset.

## Limits

An index can use up to 64 MiB, stored or decompressed, and 4,194,304 pickle steps.
The objects those steps create can use an estimated 256 MiB, including any the
index later discards. An index of 150,000 ordinary files fits. This release has
no runtime override for these limits. A list of ranges that several files share
counts once for each file. Member bytes share `artifact_limits.expanded_bytes`.
