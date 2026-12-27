# DXBC and SPIR-V shader bytecode

Use `inspect_artifact` on a standalone compiled shader to identify the shader
model or the declared entry points. Recognition uses the first four bytes, so a
renamed file works. Inspect the root occurrence's `format_metadata` and check
coverage before treating a missing declaration as absent.

```sh
rea inspect-artifact ./pixel.dxbc --detail complete --json
rea inspect-artifact ./lighting.spv --detail complete --json
rea extract-artifact ./pixel.dxbc --output-root ./shader-parts --json
```

## DXBC

The root lists the declared version, total size, part count and the 16 stored
checksum bytes as `digest_md5`. REA does not verify the checksum. Each row
in `parts` gives the FourCC, its known name, and the payload's byte offset and
size. The offset skips the eight-byte part header. Each `dxbc-part` entry
extracts exactly those stored bytes. Unknown parts such as `PRIV` and `XVND`
stay opaque. Their encoding and purpose are unknown. If a payload is cut
short, coverage is unknown and the intact parts keep their directory indices.

For a `DXIL` part, `dxil.program_version` preserves the version word and
derives the shader kind and model. For example, `0x66` means pixel shader
`ps_6_6`. The bitcode offset is relative to the bitcode header eight bytes
into the payload. Add the part offset, eight and `bitcode_offset` to locate
the bytes in the file. The LLVM magic check establishes only a prefix match.
`RTS0` reports the root signature version. `ILDN` carries a debug name,
which REA reads without opening any referenced file.

See the [DirectX container layout](https://llvm.org/docs/DirectX/DXContainer.html)
and [DXC program headers](https://github.com/microsoft/DirectXShaderCompiler/blob/main/include/dxc/DxilContainer/DxilContainer.h).

## SPIR-V

The header records byte order, version, generator word and its tool and
version fields, ID bound and schema. REA walks instruction lengths in either
byte order. It records capabilities, extension strings and entry points with
execution models. Unrecognized capability and model IDs retain their numbers.
Other instructions are skipped. A malformed or short instruction stops the
walk with unknown coverage and preserves earlier declarations.

`instructions.bin` contains the original bytes after the 20-byte header,
including any unexamined tail. `examined_words` counts words in successfully
walked instructions. Keep the original module for tools that require its header.
See the [SPIR-V specification](https://registry.khronos.org/SPIR-V/specs/unified1/SPIRV.html)
and [reader limits](../../reference/limits-and-recovery.md).

## Shaders inside a host program

```sh
rea inspect-gpu-code-objects ./game.exe --detail complete --json
```

Look for `dxbc-candidate` and `spirv-candidate` in `objects`. REA checks
headers in file-backed, uncompressed read-only data sections of PE, ELF and
thin Mach-O hosts. A DXBC range uses the declared size that fits in the section.
A SPIR-V range covers only the header because the module declares no overall
length. These locations are leads for further inspection. They establish
neither valid programs nor GPU targets. No shader is executed or decompiled.
