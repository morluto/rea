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

For source-line results, match the row's `header_line` to the corresponding
entry in `source_tables` to read the recorded module, source path, and section.

The reader accepts the documented RAD Studio-style table syntax in UTF-8 text, with or without a BOM. Source paths are recorded metadata. An executable association stays unverified. Converting a MAP coordinate to a file offset, relative virtual address, or loaded address requires independent mapping evidence. [RAD Studio MAP format](https://docwiki.embarcadero.com/RADStudio/Alexandria/en/Map_Debug_File)
