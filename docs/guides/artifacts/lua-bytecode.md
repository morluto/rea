# Lua precompiled chunks

`inspect-artifact` and `extract-artifact` read a Lua precompiled chunk
(`.luac`, or any file name) written by the reference `luac` for Lua 5.1, 5.2,
5.3 or 5.4, or by LuaJIT 2.0 or 2.1. It also reads the Lua 5.1 chunks that
OpenWrt and TP-Link Archer router firmware use. The chunk is inventoried as a
container. Each function prototype in it is a member holding that prototype's
instruction array, so the code of one function can be hashed and extracted on
its own.
Nothing is executed and no Lua installation is needed.

The four-byte signature `\x1bLua` (`1b 4c 75 61`) selects PUC-Rio Lua 5.1-5.4.
If the chunk ends after the signature, the reader reports a truncated version
byte at offset 4. A version outside `0x51`-`0x54` is refused as unsupported.
For a supported version, a missing format byte at offset 5 is reported
as truncated and a nonzero one as malformed.

As in Lua's own loader, a first line that starts with `#`, such as
`#!/usr/bin/lua`, may come before `\x1bLua`. `chunk_offset` then gives the
offset of the signature. All other offsets still count from the start of the
file, so a refused format byte is at `chunk_offset` + 5.

The three-byte signature `\x1bLJ` (`1b 4c 4a`) selects LuaJIT 2.0 (`0x01`) or
2.1 (`0x02`). If the chunk ends after `\x1bLJ`, the reader reports a truncated
version byte at offset 3. Any other LuaJIT version byte is refused as
unsupported.

## Header

`format_metadata` on the root (`kind: "lua-bytecode"`) reports what the
header declares:

- `version` and `version_byte`.
- `format_byte`, normally `0x00` for Lua 5.1-5.4, and `null` for LuaJIT.
- `endianness`. Lua 5.1 and 5.2 declare it in a header byte. Lua 5.3 and 5.4
  do not: the reader takes the byte order from the `LUAC_INT` conversion
  check, so a chunk whose check does not match either order is refused. LuaJIT
  declares it via the `BCDUMP_F_BE` flag (`0x01`).
- `chunk_offset`: present only when a `#` line precedes the chunk.
- `header_bytes`: 12 for 5.1, 18 for 5.2, 33 for 5.3 and 31 for 5.4; for
  LuaJIT, the offset immediately after the header flags and optional chunk name.
- `sizes`: the `int`, `size_t`, `instruction`, `integer` and `number` widths
  the chunk declares. A version that writes none of a field reports `null`
  there. `instruction` is always 4.
- `checks`: whether `LUAC_DATA`, `LUAC_INT` and `LUAC_NUM` matched. The three
  are `null` for a version that writes no such check.
- `integral_numbers` is `false` for accepted 5.1 and 5.2 chunks and `null`
  for later versions and LuaJIT. A flag of 1 at offset 11 declares integral
  `lua_Number` values and is refused as unsupported. In 5.1, a 4 there is the
  `lua_Integer` width written by the
  [LNUM patch](#lua-51-from-openwrt-and-tp-link-routers); other values above 1
  are refused.
- `opcode_order`: present only on Lua 5.1 chunks with the LNUM patch.
- `main_upvalues`: the main chunk's declared upvalue count, 5.3 and 5.4 only.
- `prototype_count`, `max_depth` and `source`. LuaJIT leaves `max_depth` as
  `null` and takes the source name from the unstripped chunk header. PUC-Rio
  Lua takes it from the main prototype.
- `trailing_bytes`: bytes after the main prototype (or after the `0x00` end
  sentinel in LuaJIT) the reader did not consume.
- `luajit`: present only on LuaJIT chunks, carrying `flags`, `big_endian`,
  `stripped`, `ffi`, and `fr2`. Unknown flag bits (outside `0x07` for 2.0 or
  `0x0f` for 2.1) are refused as unsupported.

A declared size the reader cannot honour is a refusal that names the field and
its header byte, not a silent guess: `instruction` other than 4, `int` other
than 4, `integer` other than 8 (4 in a Lua 5.1 LNUM chunk), `number` other
than 8, and `size_t` other than 4 or 8. The declared sizes are settled before `LUAC_INT` and `LUAC_NUM` are
read, because a 32-bit build writes four-byte checks and reading eight bytes
of them would call a valid chunk malformed.

## Prototypes

Every prototype is one member at `prototypes/NNNN/code.bin`, numbered in
the order the chunk writes them, with the index padded with zeros to at least
four digits. PUC-Rio Lua starts with the main prototype, then visits its
children depth first. LuaJIT puts children before their parent.
`source_location` is the file range of that
prototype's instruction array, so extraction writes those bytes unchanged.

`kind: "lua-bytecode-entry"` on a member reports:

- `prototype`, `parent` and `depth`. In PUC-Rio Lua the main prototype has
  `parent: null` and depth 0. In LuaJIT only the file order is known.
- `source`, `linedefined`, `lastlinedefined`, `parameters`, `is_vararg` and
  `max_stack`. In Lua 5.1, 5.3 and 5.4, a missing source name inherits the
  enclosing prototype's name. A declared name that the reader cannot
  retain gives `null` in every version.
- `instructions`, the declared code length in instructions, and `code`, the
  byte range those instructions occupy. Every instruction is 4 bytes.
- `constants`, `upvalues` and `children`. LuaJIT leaves `children` as `null`.
- `line_info`: whether PUC-Rio Lua kept a line table or LuaJIT declares a
  nonempty debug block. PUC-Rio Lua counts debug names without decoding their
  text.
- `luajit`: present only on LuaJIT prototype entries, carrying the prototype
  header's raw `flags`, `framesize`, `sizekgc`, `sizekn`, `sizedbg`,
  `firstline`, and `numline`.

For PUC-Rio Lua, the reader uses each constant's tag to skip its value.
String constants are skipped without being decoded, so an undecodable string constant
is not a limitation. A tag outside the set the version writes is refused as
malformed.

### Read a child prototype's source in Lua 5.2

Lua 5.2 stores the source name in the debug block after the children.
REA reads the children before it knows the parent's name and does not
fill in their missing names afterward.

For example, when the main prototype declares `@parent.lua` and its
first child omits the name, `prototypes/0001/code.bin` reports
`source: null` in 5.2 and `source: "@parent.lua"` in the other three
versions. All four inventories can have complete coverage. An explicitly
empty name gives `source: ""` in all four. Check the chunk version and
the child's `parent` index before attributing its code to a source file.

### Compare chunks with matching instruction arrays

Compare the original chunks as well as their extracted `code.bin` files.
The same instructions can refer to different values at the same constant
index. A matching `constants` count only tells you how many entries each
prototype declares.

For example, take two Lua 5.4 chunks with three identical instructions and
one string constant in the main prototype. Change only `alpha` to `bravo`.
Both inventories report `instructions: 3` and `constants: 1`, and both
extractions produce the same 12 bytes in `prototypes/0000/code.bin`.
Keep the original chunks for a version-aware reader that can resolve the
constant referenced by an instruction.

## LuaJIT 2.0 and 2.1 layout

LuaJIT chunks follow `lj_bcdump.h`: `\x1bLJ`, a version byte (`0x01` for
`"luajit-2.0"`, `0x02` for `"luajit-2.1"`), unsigned LEB128 flags
(`BCDUMP_F_BE`, `BCDUMP_F_STRIP`, `BCDUMP_F_FFI`, and `BCDUMP_F_FR2` in 2.1),
an optional chunk name when unstripped, a sequence of ULEB128-sized prototype
blocks written bottom-up (children before their parent), and a `0x00` end
sentinel.

Each prototype header gives `flags`, `numparams`, `framesize`, `sizeuv`,
`sizekgc`, `sizekn`, `sizebc`, and (when unstripped) `sizedbg` plus `firstline`
and `numline` when `sizedbg > 0`. The `sizebc` four-byte instructions start
immediately after the prototype header and are exposed as
`prototypes/NNNN/code.bin` in file order. The reader skips the constant payloads
and reports `parent`, `children`, `depth`, and `max_depth` as `null` because
it has not established the prototype hierarchy. `constants` reports
`sizekgc + sizekn`, `linedefined` reports
`firstline` (or `0`), and `lastlinedefined` reports `firstline + numline` (or
`0`). ULEB128 values must fit within 5 bytes and an unsigned 32-bit integer.

## Lua 5.1 from OpenWrt and TP-Link routers

OpenWrt builds Lua 5.1 with the
[LNUM patch](https://github.com/openwrt/openwrt/tree/main/package/utils/lua/patches),
which stores integer constants separately. The header is 12 bytes, but the
byte at offset 11 holds `sizeof(lua_Integer)`, reported as `sizes.integer`.
Constant tag 9 is a signed integer of that width. Only the 4-byte width is
read. `lua_Number` stays an 8-byte float, so `integral_numbers` is `false`.

TP-Link's Archer firmware uses the same layout with a different number for
every opcode except `VARARG`. The header does not say so. The order is
`enum OpCode` in `ibase/lua/src/src/lopcodes.h` of the GPL source TP-Link
publishes, for example
[for the Archer AX55 V1](https://static.tp-link.com/upload/gpl-code/2022/202208/20220829/GPL_AX55v1.tar.gz).

`opcode_order` is inferred from the instructions. The compiler ends every
function with `RETURN 0 1`, which is `0x0080001e` in the standard order and
`0x00800023` in TP-Link's. In every prototype, the opcode numbers, first
registers, jump targets, and the indices in `LOADK`, `GETGLOBAL`, `SETGLOBAL`
and `CLOSURE` must also be valid:

- `standard`: all prototypes fit the standard order. Use a Lua 5.1 disassembler
  that accepts LNUM chunks.
- `tp-link-archer`: all prototypes fit TP-Link's order. A disassembler with the
  standard Lua 5.1 table names the wrong instructions without an error.
- `unknown`: they fit neither. The inventory is still complete, but do not
  assume an opcode table for `code.bin`.

This shows which order the chunk fits, not who compiled it. A very short chunk,
or another order that only swaps similar opcodes, can fit by chance.

## Layout differences

The four versions differ in the ways the reference `lundump.c` differs, and
the reader follows each one:

- 5.1 and 5.2 store a string's trailing NUL; 5.3 and 5.4 declare the text
  length plus one and write only the text.
- 5.1 and 5.2 write child prototypes inside the constant block, after the
  constants and before the upvalue descriptors. 5.3 and 5.4 write the
  upvalue descriptors first and the children last.
- 5.2 and 5.3 write a two-byte upvalue descriptor; 5.4 writes three bytes.
- Line entries are 4-byte integers before 5.4 and one byte from 5.4 on.
- 5.1 through 5.3 use fixed-width counts. For string sizes, 5.1 and 5.2
  use `size_t`. In 5.3 the first byte gives the size unless it is `0xff`,
  in which case the following `size_t` gives the size. 5.4 uses unsigned
  varints for both counts and string sizes.

## Coverage

Coverage is `complete` when the prototype and instruction inventory reaches
the end without a limitation. LuaJIT coverage does not include the contents
of constant or debug payloads. When coverage is `unknown`, a limitation
names the problem:

- A Lua 5.3 or 5.4 main closure whose `main_upvalues` differs from the
  main prototype's `upvalues`. Both counts and the code regions remain available.
- Bytes after the main prototype in PUC-Rio Lua or after the `0x00` end
  marker in LuaJIT. `trailing_bytes` reports this unconsumed remainder.
- A source name longer than 512 bytes, or one that is not valid UTF-8. The
  length is reported and the text is `null`.

The reader retains the first 16 limitations of one chunk. A chunk that would
produce more reports that the rest are not listed, so a crafted chunk cannot
fill the report with repeated lines.

A truncated chunk is refused with the field and offset that ran out. A
constant tag the version does not write is refused as malformed, and a
declared size the reader cannot honour is refused as unsupported. A
`linedefined` or `lastlinedefined` that is negative, or above 4,294,967,295,
is refused as malformed.

Exceeding a prototype allowance returns `resource_constraint` with
`details.refusal.kind` set to `fixed_ceiling`. For PUC-Rio Lua, a chain
reaching depth 64 fits the nesting allowance, while depth 65 exceeds it.
Raising `artifact_limits.expanded_bytes` cannot change these ceilings. Select
another complete chunk within the allowance if it can answer the same question.

## Limits

The chunk byte ceiling is 32 MiB (`The Lua bytecode chunk byte ceiling`). A
chunk is one unit: its prototype tree cannot be addressed without walking it
from the first byte, so the whole chunk is read in one pass. Both formats
allow up to 65,536 prototype records (`The Lua chunk prototype allowance`)
and 8 MiB of generated prototype paths in total (`The Lua chunk prototype
path allowance`). PUC-Rio Lua also limits nesting to 64 levels
(`The Lua chunk prototype nesting allowance`). These ceilings have no
runtime override. The aggregate instruction bytes also count toward
`artifact_limits.expanded_bytes`.

## Using the extracted code

Extraction writes `prototypes/NNNN/code.bin` for each prototype: that
prototype's original instruction array. Choose a Lua bytecode disassembler
for the version shown in the report.

That byte range is not a headerless machine-code image, so
[raw-binary analysis](../../providers/raw-binary.md) does not take it: raw
binary needs one of the CPU families it admits and a caller-supplied entry
point, and a Lua chunk has neither.
