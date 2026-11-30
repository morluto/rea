# Unix ar archives

Use `rea inspect-artifact libexample.a --json` or MCP `inspect_artifact` to
inventory a local Unix ar archive. Recognition uses the archive signature.
Debian packages keep their dedicated inspection route.

The inventory records member names, byte ranges and the mode, owner IDs and
modification time recorded in the header. GNU name-table references and BSD
inline names are supported. Symbol tables are counted separately. For GNU thin
archives, the original path and recorded size appear as declaration metadata.
REA does not open referenced files.

A malformed or truncated member leaves earlier observations available with
unknown coverage. The reader bounds retained metadata to 65,536 headers,
4 KiB per extended name, 4 MiB for the GNU name table, and 8 MiB for
retained names and logical paths.
