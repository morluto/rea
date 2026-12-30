# Delphi MAP symbols and source lines

Use a saved MAP file to look up a recorded segment and offset.
`rea inspect-artifact program.map --json` identifies the MAP from its table
header and suggests `inspect_delphi_map`. Run the lookup directly if the
header is outside the initial probe.

```sh
rea inspect-delphi-map program.map --address 0001:00001000 --json
```

Ask your agent to call `inspect_delphi_map` with the MAP's absolute path and the same address. The default `publics` collection returns recorded symbols and aliases. Use `--symbol 'MyUnit.DoWork'` for an exact, case-sensitive name lookup. Select `--collection lines` to look up recorded source lines. Pass `page.next_offset` as the next `offset` with the same filters to retrieve additional rows.

The result includes the file digest, recorded coordinates, and row provenance. The two public tables can list the same symbol in different orders. REA joins rows with the same coordinate and exact name and reports the first line and number of observations in each table. A broken row makes that collection partial. If the selected file has no table for that collection, `page.table_present` is false.

The `program_entry_point` field gives the first recorded entry coordinate and
its line in the MAP, the number of declarations, and the first conflicting
coordinate if one appears. A null value means the scan found no valid entry
declaration.

For source-line results, match the row's `header_line` to the corresponding
entry in `source_tables` to read the recorded module, source path, and section.
If a malformed coordinate still has both fields separated by a colon, REA keeps
reading later pairs on that MAP line and reports partial coverage.

Use `--collection segments` to read the detailed segment table. In MCP, pass
`collection: "segments"`. Each row gives the recorded start coordinate,
hexadecimal length, class, name, group, module, any recorded ACBP or ALIGN
attribute, and the line in the MAP file. Keep rows with the same start
coordinate separate so you can see every contributing module.
`--address` matches the recorded start exactly. [RAD Studio detailed segment table](https://docwiki.embarcadero.com/RADStudio/Athens/en/Detailed-Segments_Map_File)

Use `--collection segment_summary` (MCP `collection: "segment_summary"`) for
the linker's `Start Length Name Class` table. Each row preserves the
printed start, hexadecimal length, segment name, class, and line in the
MAP. Filter by the start exactly as printed. Its address space remains
unverified against an executable. [RAD Studio MAP format](https://docwiki.embarcadero.com/RADStudio/Alexandria/en/Map_Debug_File#Map_Debug_File_Content_and_Format)

The reader accepts the documented RAD Studio-style table syntax in UTF-8 text, with or without a BOM. Source paths are recorded metadata. An executable association stays unverified. Converting a MAP coordinate to a file offset, relative virtual address, or loaded address requires independent mapping evidence. [RAD Studio MAP format](https://docwiki.embarcadero.com/RADStudio/Alexandria/en/Map_Debug_File)
