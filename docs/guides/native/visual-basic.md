# Visual Basic 5 and 6 executables

`inspect_visual_basic` / `inspect-visual-basic` reports whether one local PE
executable was built by Classic Visual Basic 5 or 6, and reads the project
structures the VB runtime uses to start it: the VB header, project
information, object table, object names and flags, methods and controls,
and the form table. It reports whether the project was compiled to native
code or P-code and locates methods in confirmed VB6 P-code builds. It does not execute
the file, does not need Visual Basic or its runtime, and does not decompile
P-code.

```bash
rea inspect-visual-basic /absolute/path/to/legacy.exe --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path:

```json
{
  "name": "inspect_visual_basic",
  "arguments": { "path": "/artifacts/legacy.exe" }
}
```

## Verdict

A VB5/VB6 EXE starts with two instructions: `push <VBHeader>` and
`call ThunRTMain`, where `ThunRTMain` is imported from `MSVBVM60.DLL` or
`MSVBVM50.DLL`. Real VB6 executables import it by ordinal 100. The reader
recognizes the project from that code and the import table; it does not
search the file for strings.

`verdict.status` is `identified` when the entry point is that stub, the
pushed address holds the `VB5!` header, and the call reaches `ThunRTMain`
through the import address table. Otherwise it is `unknown` with
`unknown_reason`:

| `unknown_reason`          | What was observed                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `not_x86`                 | the image is not 32-bit x86, which VB5/VB6 never produced                                             |
| `no_entry_stub`           | the entry point is not `push imm32; call rel32`; entry bytes that could not be read are in `issues`   |
| `header_unmapped`         | the pushed address does not resolve to one file location; an ambiguous mapping is also in `issues`    |
| `header_magic_mismatch`   | the pushed address does not hold `VB5!`                                                               |
| `runtime_call_unresolved` | the call does not reach `ThunRTMain` in a VB runtime import; an unreadable call target is in `issues` |

`entry` reports the stub's RVA and file offset, the header address it pushes,
the first 4 bytes found there, and the call target. `runtime` reports the DLL
name as stored, the import ordinal when there is one, and the IAT slot.

ActiveX DLLs and OCX controls reach their header through exported functions
rather than the entry point, so they report `no_entry_stub` and are not read.

## Structures

Every structure carries `place` with its `rva` and file `offset`. Each pointer
is resolved through the PE section table before it is read. A pointer that is
not backed by file bytes, maps ambiguously, reaches a string without a NUL,
or reaches a structure whose back-pointer does not match its owner is listed
in `issues` with the stored address and a reason. So is a nonzero count whose
table pointer is null (`null_table`), and an import table the shared import
reader could not read in full (`imports_unreadable`, with the reader's own
failures in the message): an unread import may claim the called slot, so the
runtime call is left unresolved. When several imports claim the called slot and do not all name the
same runtime entry, the call is left unresolved (`conflicting_imports`). The structure that was not read stays unknown and coverage is
`partial`.

- `header`: runtime build, language DLLs and LCIDs, the `Sub Main` address
  (null when the project starts with a form), thread and form counts, and the
  project description, EXE name, help file and project name.
- `project`: the project information version, code range, and
  `native_code_va`. `compilation` is `native` when that address is set and
  `p-code` when it is zero.
- `object_table`: declared, compiled and in-use object counts and the project
  name stored there.
- `objects`: one entry per object, in object-table order:
  - `name`, `type_flags` as stored, and `kind`: `module`, `interface-object` or `form`.
    The Form flag identifies `form`; other interface-bearing objects retain
    `interface-object` because the flags alone do not distinguish classes
    from every designer.
  - `method_names`: the public method names by slot. Compilers leave other
    data in some slots; such a slot is null and counted in
    `unresolved_method_name_slots` rather than reported as a name. VB6
    stores no names table for standard modules, so theirs is usually empty.
  - `methods`: read in confirmed VB6 P-code builds only. Each entry is `p-code` when it
    reaches a procedure descriptor that points back to this object, with the
    descriptor, the P-code byte range, and the frame and argument sizes;
    `null` for an empty slot; `not-p-code` when the entry is readable but
    reaches no such descriptor; or `unknown` when the entry or descriptor is
    not file-backed, with the reason in `issues`.
  - `event_count`, `control_count` and `controls` for forms and classes. Each
    control has its name, its ID (`65535` for the form itself), its
    event-handler slot count, and the interface GUID it names in
    `type_guid`.
- `gui_table`: one entry per form with the form GUID, packed GUI type/flags as `object_type_raw` and the
  byte range of its serialized properties.

Names are ANSI in an unknown code page. Text that is plain ASCII is returned
in `text`; anything else is returned as `hex` so no bytes are guessed.

## Delivery and limits

Without `detail`, the result is the complete Evidence when it fits the agent
result budget. A larger result is retained and replaced by a summary with the
verdict, runtime, compilation, coverage, project name, form count and one
line per object (name, kind, method, control and event counts and the number
of P-code methods). `inspect_analysis_view` with kind `evidence-json` pages
the complete record. Pass `detail: "complete"` to return it directly.

`max_file_bytes` (default 64 MiB) bounds the bytes read; the file may be
larger. `max_objects` (default 4096), `max_controls` (default 16384) and
`max_methods` (default 65536) bound the objects, controls and P-code method
entries examined. When one stops the work, `coverage.stop_reason` names it
and coverage is `partial`; raise it to read the rest.

## Not covered

- VB6 P-code is located but not disassembled or decompiled. VB5 method
  discovery uses a different layout and is not decoded; its metadata remains
  available with `unsupported_layout` and partial coverage. Native method bodies
  are not located.
- Control types are reported as GUIDs. Form property data is located but not
  decoded.
- The external component (OCX) table is not read.
- VB5 executables are accepted by their `MSVBVM50.DLL` import name or ordinal 100; the
  reader has been checked against real VB6 executables only.
