# PlayStation executable analysis with Ghidra

Use `open_binary` with an extracted PS-X EXE file for static analysis. On the
CLI, take the entry address from `initial_pc` in `rea inspect-artifact` and
pass it to `rea function`:

```sh
rea function ./program.psx 0x80010010 --provider ghidra --json
```

The `psx-exe-r3000a-static-v1` profile preserves the full original file digest
and maps the bytes at file offset `0x800` to the declared load address. It
records the entry, GP, BSS and initial stack. If the header leaves the stack
base unset, the initial stack remains unknown. Ghidra creates an ephemeral
program database and leaves the selected file unchanged.

The declared payload must be complete, with at most the final 2048-byte
sector's padding. The entry must be aligned and lie inside the payload.
The payload and BSS must fit the original PlayStation's 2 MiB of RAM and must
remain disjoint even when the header uses cached or uncached aliases. Inspect
a truncated or unadmitted file with `rea inspect-artifact` to see its header
and captured source ranges. [PS-X EXE inventory and extraction](../guides/firmware/psx-exe.md)

The profile pins Ghidra's `MIPS:LE:32:default` language and `default` compiler
spec. It analyzes the file without running target code. Generic MIPS analysis
leaves GTE, load-delay, BIOS, and runtime-overlay behavior unverified. On an
open target, `inspect_native_load_image` reports the provider's measured
mappings. Use `address_to_file_offset` to locate an instruction in the
original file. The Windows Ghidra P0 profile does not admit PS-X EXE files.

## Verification

With a compatible, installed Ghidra and JDK, run the verifier on a supported
Linux or macOS host:

```sh
GHIDRA_INSTALL_DIR=/path/to/ghidra JAVA_HOME=/path/to/jdk npm run verify:ghidra:psx
```

The verifier builds a synthetic executable. It checks CLI and MCP analysis,
original-file identity, text and BSS mappings, entry registers, saved snapshot
replay, and owned process cleanup.
