# Offline ShellBag inspection

REA can inspect an explicit offline `NTUSER.DAT` or `UsrClass.dat` registry hive for
Windows ShellBag evidence.

## Public surfaces

- MCP: `inspect_shellbags`
- CLI: `inspect-shellbags <path>`

The provider opens the caller-selected regular file read-only. It does not open
a live registry, modify a hive, carve deleted records, or infer a username from
a hive filename or path.

## Parsed roots

- `NTUSER.DAT`: `Software\Microsoft\Windows\Shell`
- `UsrClass.dat`: `Local Settings\Software\Microsoft\Windows\Shell`

Under those roots, REA reads `BagMRU` hierarchy entries, `MRUListEx` ordering,
`NodeSlot` values, and bounded raw `Bags` view-settings values.

## Interpretation limits

Embedded FAT timestamps reflect what the Shell stored when the folder view was
created or updated; MRU ordering reflects recency of shell view usage. Neither is
a filesystem access log, and chronology between different folders cannot be
established from ShellBags alone.

## Limits

The default limits are:

- Maximum hive: 512 MiB
- Maximum BagMRU depth: 32
- Maximum records: 100,000
- Maximum decoded string: 4096 characters
- Maximum raw value: 64 KiB
- Maximum ShellItems per value: 64

Limit hits and malformed/truncated records are retained as diagnostics. Unknown
ShellItems remain visible with bounded raw evidence.

## User attribution

User attribution is emitted only when the caller explicitly supplies
`user`/profile context. Bare filenames such as `NTUSER.DAT` never establish
attribution.
