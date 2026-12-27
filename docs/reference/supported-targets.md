# Supported targets and requirements

REA requires Node.js 22.x (>=22.23.4), 24.x (>=24.22.1), or 26.12.1+, plus npm.
Check [your computer](#host-compatibility) first, then [the file or app](#target-types)
you want to inspect.

## Host compatibility

Use the row for the computer **running REA**. Ask your agent to check it, or run
`node -p "process.platform + ' ' + process.arch"` in the same terminal as REA.
For example, `win32 x64` means Windows with x64 Node.js. The file can use a
different operating system or processor. A Windows x64 computer can inspect
an ARM64 program without running ARM64 Node.js.

| Host and Node.js architecture | Options for compiled programs                                                                                                                                                                                 | Evidence and limits                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux x64                     | Ghidra, Hopper, [IDA](../providers/ida-provider.md#verification) and [Kuna](../kuna-provider.md). [Automatic Hopper installation](../getting-started/installation.md#hopper) supports selected distributions. | Package and portable tests, plus [real provider checks](../testing-lanes.md) on selected installations. Kuna 1.1000 was verified inside WSL2. |
| Linux arm64                   | Ghidra needs a [matching native decompiler](../getting-started/installation.md#ghidra). Hopper's Linux packages require x64.                                                                                  | Package tests and [Ghidra CLI and MCP checks on Ubuntu arm64](https://github.com/morluto/rea/actions/runs/49371186119/job/151944145943).      |
| macOS arm64 (Apple silicon)   | Hopper, Ghidra with a [native decompiler](../getting-started/installation.md#macos-arm64-native-decompiler), [IDA](../providers/ida-provider.md#verification) or [Kuna](../kuna-provider.md).                 | Package and Apple tests, plus real Ghidra 12.2, IDA and Kuna checks on specific installations.                                                |
| macOS x64 (Intel)             | Hopper or Ghidra with a [matching decompiler](../getting-started/installation.md#missing-macos-native-decompiler).                                                                                            | Intel package tests run during full CI checks.                                                                                                |
| Windows x64                   | [Experimental, read-only Ghidra](../providers/windows-ghidra-p0.md) on local NTFS/ReFS drives and [IDA](../providers/ida-provider.md). No Hopper, native Kuna or live terminal capture.                       | Windows Server tests cover packaged process controls. See the provider guides for tests on specific installations.                            |
| Windows arm64                 | The bundled Windows helper needs x64 Node.js. Native arm64 Node.js cannot use it for Ghidra, JADX or the JavaScript analysis worker.                                                                          | Java metadata and [APK signatures through CLI and MCP](https://github.com/morluto/rea/actions/runs/49425710458/job/152137414192).             |

[Binary Ninja](../providers/binary-ninja.md#verification) also works with a file you already have open in its GUI. Earlier versions of this integration were tested on macOS arm64 and Windows x64. See the guide for the versions and files tested.

These version numbers describe what the programs need to run.
[Node.js supports an OS release only while its vendor does](https://github.com/nodejs/node/blob/v24.22.1/BUILDING.md#platform-list).

- REA checks for **macOS 12 or newer**. On macOS 12 through 13.4,
  use [Node.js 22](https://github.com/nodejs/node/blob/v22.23.4/BUILDING.md#platform-list)
  at 22.23.4 or later in that series. The official
  [Node.js 24](https://github.com/nodejs/node/blob/v24.22.1/BUILDING.md#platform-list)
  and [Node.js 26](https://github.com/nodejs/node/blob/v26.12.1/BUILDING.md#platform-list)
  builds require macOS 13.5 or newer. SQLite inspection is unavailable on Node.js 22.
- For **JavaScript analysis and other tools that start a process**, Linux needs
  a [procps-compatible `ps`](../getting-started/installation.md#linux-owned-process-prerequisite).
  On macOS, REA uses a packaged helper when available. Otherwise, it checks
  the Swift toolchain and reuses a verified helper or builds one.
  [Terminal capture](../guides/runtime/process-capture.md) also
  needs the native terminal module. Comparing saved captures works on Windows.
- On **Windows**, the [native helper](https://github.com/morluto/rea/blob/main/native/windows/README.md) uses
  Windows 10 or newer system APIs. Use **WSL2** for Linux workflows such as
  [ELF analysis](../providers/windows-ghidra-p0.md#elf-targets-on-windows)
  or [Kuna](../kuna-provider.md#windows-with-wsl2). Run Node.js, REA and the
  provider inside the same Linux distribution. Use Linux paths and start your
  agent's REA server there. For Mach-O, see
  [Windows Ghidra's recovery guidance](../providers/windows-ghidra-p0.md#mach-o-targets-on-windows).
- On **Linux**, the Node.js platform tables above list kernel 4.18 and
  glibc 2.28 as the baseline for the standard x64 and arm64 builds.
  REA checks the distribution separately. `rea doctor` recognizes NixOS
  and the apt, dnf and pacman families.
- The [Nix package](../getting-started/installation.md#nixos) targets x86_64
  and aarch64 Linux. Run `nix flake check` to test the installed commands.
  The optional [NixOS guest test](../getting-started/installation.md#declarative-nixos-installation)
  also exercises the system module, per-user setup, MCP startup and built-in
  ELF inspection. Verify external providers on your own host.
- Alpine uses musl. [Node.js 26 has a separate Linux x64 musl build](https://github.com/nodejs/node/blob/v26.12.1/BUILDING.md#official-binary-platforms-and-toolchains).
  [Alpine 3.24 checks](https://github.com/morluto/rea/actions/runs/50081800227)
  exercised package startup and built-in ELF inspection on x64 and arm64 with
  REA 7.1.0 and Node.js 26.12.1. MCP doctor passed with `procps-ng`.
  To use MCP on Alpine, run `apk add procps-ng` as an administrator.
  Live terminal capture needs a glibc-based Node.js runtime on Linux.
  Android/Termux and FreeBSD lack full REA host verification.
  Some built-in readers may still work on these systems.

A package test checks that REA can start and perform selected tasks.
Check optional tools separately. For example, ask your agent to check Ghidra
or run `npx rea-agents@latest doctor --provider ghidra` before using it.
See [provider setup](#choosing-a-deep-analysis-provider) for other options.

## Target types

For worked examples by target type, see the [guides on rea.tools](https://rea.tools/guides/).

Use `inspect-artifact` or `inspect_artifact` to identify JVM class files and
record their SHA-256 digests, internal names, class-file versions, access flags and
declaration counts. The class and superclass indexes name constant-pool entries.
A zero `super_class_index` means no superclass was declared. A nonzero index
with a null `super_internal_name` means the name could not be decoded.
`access_flag_names` lists recognized bits from the file. REA keeps the raw
`access_flags` value and does not load the named classes or need a JDK.
For field and method declarations, use [JVM member inspection](../getting-started/cli.md#inspect-jvm-members).
Use the [Android APK workflow](../guides/android/android-analysis.md) for DEX.

Archive inventories recognize a `jvm-class` from the complete member bytes,
even when the file has been renamed. The class identity scan covers up to
16 MiB per member. If the scan limit prevents identification, the entry
reports the limit in `limitations` and keeps its observed SHA-256. A complete
inventory can therefore contain a member with `artifact_format: "unknown"`
and `hash_status: "verified"`.

Use the occurrence ID to extract the original bytes and compare the
extracted SHA-256 with the inventory. Extraction preserves the size that
triggered the limit. For example, with a 16 MiB class plus one byte,
both `inspect-artifact` and `inspect-jvm-members --table methods` can
reject the extracted file with `target_unavailable`. Check
`details.reason` for the class identity limit before treating the file as
damaged or trying a smaller method page.

| Target                  | What REA returns                                                                                                                             | Requirements and guide                                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop installations   | Runtime candidates, supporting files, component markers and next probes                                                                      | Built-in bounded directory/header inspection; [desktop applications](../desktop-applications.md)                                                                 |
| Native binaries         | Pseudocode, assembly, strings, symbols, calls and references                                                                                 | Hopper, Ghidra, IDA, Binary Ninja or Kuna. See [native analysis](../guides/native/native-investigation.md)                                                       |
| Offline ELF layout      | Sections, segments, original symbols/relocations and static mitigation candidates                                                            | Caller-supplied pwntools on Linux x64; [binary diagnostics](../guides/native/binary-diagnostics.md)                                                              |
| Go binaries             | Embedded compiler version, modules, replacements and build settings                                                                          | Built-in static ELF/PE/thin or universal Mach-O inspection; no Go installation required                                                                          |
| GPU code objects        | CUDA/HIP/AMDGPU targets and ABI, kernel and AMD PAL pipeline declarations, retained PTX text                                                 | Built-in static ELF/PE/fatbin/CUBIN/PTX inspection; [GPU code objects](../gpu-code-objects.md)                                                                   |
| Model artifacts         | GGUF / safetensors (including shard indexes) / PyTorch / pickle declarations, tensors, pickle references and totals                          | Built-in header inspection and static pickle walk, never unpickled; optional full-file hash; [model files](../model-artifacts.md)                                |
| IL2CPP metadata         | Unity global-metadata.dat assembly images, type and method names and index ranges                                                            | Built-in static decoding of versions 24, 27, 29, 31 and 39; version 108 gets partial header and bounded string observation only; no Unity required               |
| Godot PCK               | Archive inventory and extraction, original header/directory facts and selected content identities                                            | Built-in static formats 1, 2, 3 and 4; no Godot required                                                                                                         |
| Qt resources            | List and extract the QML, images and other files in `.rcc` files and in programs and libraries built with Qt                                 | Built-in static reader, no Qt required; [Qt resources](../guides/native/qt-resources.md)                                                                         |
| Flash SWF files         | FWS, CWS and ZWS headers, tag counts, top-level binary data, script blocks and inferred ActionScript for movies and sprites                  | Built-in static reader; [Flash SWF files](../guides/artifacts/swf-artifacts.md)                                                                                  |
| Amiga Hunk executables  | Hunk list, memory flags, relocation counts, symbols and stored code and data ranges                                                          | Built-in static Hunk parsing; [Amiga Hunk executables](../guides/native/amiga-hunk-executables.md)                                                               |
| JAR, WAR and EAR        | List and extract stored entries by occurrence, including nested archives                                                                     | Built-in ZIP reader. No JDK required.                                                                                                                            |
| Java runtime images     | Module names, resource inventory and extraction for `lib/modules` files (jimage 1.x), stored or zip-compressed                               | Built-in static reader, no JDK required; [Java runtime images](../guides/artifacts/jimage-runtime-images.md)                                                     |
| tar archives            | Member inventory and extraction for stored and gzip tar, including `.unitypackage`                                                           | Built-in static ustar, pax and GNU headers; [tar archives](../tar-archives.md)                                                                                   |
| Unix ar archives        | GNU and BSD member inventory, thin references, and stored-member extraction                                                                  | Built-in static reader; [Unix ar archives](../guides/artifacts/ar-archives.md)                                                                                   |
| .NET resource sets      | Named strings, byte arrays, streams and primitives with decoded values; serialized objects listed by type                                    | Built-in static reader; [.NET resource sets](../guides/managed/dotnet-resources.md)                                                                              |
| Protobuf descriptors    | FileDescriptorProtos from Google.Protobuf Reflection classes in .NET assemblies, as a FileDescriptorSet                                      | Built-in static CIL reading; [protobuf descriptors](../guides/managed/protobuf-descriptors.md)                                                                   |
| .NET feature inventory  | Enums, constant enum arguments and GUID literals in .NET assemblies, with CIL sites                                                          | Built-in static CIL reading; [feature inventory](../guides/managed/feature-inventory.md)                                                                         |
| WPF BAML documents      | Element tree, names, keys, connection IDs, property values, bindings and resource references of compiled XAML                                | Built-in static reader; [WPF BAML documents](../guides/managed/baml.md)                                                                                          |
| .NET assembly resources | Manifest resources embedded in a managed assembly, listed and extracted as stored bytes                                                      | Built-in static reader; [.NET resource sets](../guides/managed/dotnet-resources.md)                                                                              |
| Switch NSO/NRO          | Module id, segment layout and hashes, NRO icon/NACP/RomFS ranges; LZ4 segments decompressed                                                  | Built-in static header parsing; [Switch executables](../guides/firmware/switch-executables.md)                                                                   |
| GPU asset headers       | DDS (incl. DX10), GLB, KTX and KTX2 header facts and declared regions; payloads not decoded                                                  | Built-in static header parsing; [GPU asset headers](../gpu-asset-headers.md)                                                                                     |
| Media asset headers     | Ogg Opus, RIFF/XMA2, Bink 2 and Vulkan pipeline-cache header facts and declared regions; payloads not decoded                                | Built-in static header parsing; [media asset headers](../media-asset-headers.md)                                                                                 |
| Game Boy ROMs           | Cartridge header, logo match, cartridge type, declared sizes, header and global checksums; nothing executed                                  | Built-in static header parsing; [Game Boy ROMs](../guides/firmware/game-boy-roms.md)                                                                             |
| Game Boy Advance ROMs   | Entry branch, logo match, title and codes, complement check, multiboot fields; nothing executed                                              | Built-in static header parsing; [Game Boy Advance ROMs](../guides/firmware/gba-roms.md)                                                                          |
| Nintendo DS ROMs        | Cartridge header, ARM9/ARM7 load facts, overlay tables and FNT/FAT file ranges; nothing decrypted                                            | Built-in static header and table parsing; [Nintendo DS ROMs](../guides/firmware/nds-roms.md)                                                                     |
| Image4 containers       | IM4P type, compression and keybag presence; IM4M properties and digests; stored payload bytes                                                | Built-in static DER parsing; nothing decrypted; [Image4 containers](../guides/apple/image4-containers.md)                                                        |
| Linux romfs images      | Superblock and per-header checksums, directory tree, symlink targets, special-node omissions and file ranges                                 | Built-in offline `-rom1fs-` reader; nothing mounted or executed; [Linux romfs images](../guides/firmware/romfs-images.md)                                        |
| ext2/ext3/ext4 images   | Superblock facts, directory tree, owners and permissions, symbolic link targets and file content                                             | Built-in offline reader; nothing mounted or executed; [ext4 images](../guides/firmware/ext4-images.md)                                                           |
| EROFS images            | Superblock facts, directory tree, owners and permissions, symbolic link targets and file content; LZ4, DEFLATE and Zstandard decoded         | Built-in offline reader; nothing mounted or executed; [EROFS images](../guides/firmware/erofs-images.md)                                                         |
| Classic Mac OS PEF      | Joy!peff container header, section table, CFM loader imports/exports, and stored section bytes                                               | Built-in static PEF parsing; nothing executed; [Classic Mac OS PEF containers](../guides/apple/pef-containers.md)                                                |
| MetaTrader programs     | EX4/EX5 program type, build, copyright/link/version properties, resource table; body and resources as stored                                 | Built-in static header parsing; nothing decrypted; [EX4 and EX5 programs](../guides/artifacts/mql-programs.md)                                                   |
| Java Card CAP files     | Package and applet AIDs, versions and component sizes added to the ZIP inventory; bytecode is not decoded                                    | Built-in static parsing; [Java Card CAP files](../guides/artifacts/java-card-cap.md)                                                                             |
| Ren'Py archives         | Version 2.0 and 3.0 `.rpa` indexes read without executing their pickle; members stored as one range extracted                                | Built-in static parsing; [Ren'Py archives](../guides/artifacts/renpy-archives.md)                                                                                |
| Nintendo 64 ROMs        | Cartridge header, CIC/IPL3 variant, CRC pair and big-endian program.z64; nothing executed                                                    | Built-in static header parsing; [Nintendo 64 ROMs](../guides/firmware/n64-roms.md)                                                                               |
| Sega Mega Drive ROMs    | Vector table, header fields, declared and computed checksum, ROM and RAM ranges; SMD dumps de-interleaved                                    | Built-in static header parsing; [Sega Mega Drive ROMs](../guides/firmware/mega-drive-roms.md)                                                                    |
| Minecraft region files  | Anvil `.mca` and McRegion `.mcr` chunk locations, timestamps and stored chunk payloads; nothing decompressed, NBT not decoded                | Built-in static table parsing; [Minecraft region files](../guides/artifacts/anvil-regions.md)                                                                    |
| Windows registry hives  | Primary `regf` hive base block, sequence and checksum state, hive bins and cell framing with file offsets; keys, values and logs not decoded | Built-in static header and table parsing; [Windows registry hives](../guides/artifacts/registry-hives.md)                                                        |
| Lua precompiled chunks  | Lua 5.1-5.4 and LuaJIT 2.0/2.1 headers and extractable instruction arrays for each prototype. Nothing is disassembled or run.                | Built-in static chunk parsing; [Lua precompiled chunks](../guides/artifacts/lua-bytecode.md)                                                                     |
| PlayStation executables | PS-X EXE header: initial PC, GP and SP, text, data and BSS ranges, region marker, size agreement; nothing executed                           | Built-in static header parsing; [PlayStation executables](../guides/firmware/psx-exe.md)                                                                         |
| UniFFI libraries        | Namespaces, objects, constructors, methods, functions, callback interfaces, contract version and checksums                                   | Built-in static PE/ELF export reading; [UniFFI libraries](../guides/native/uniffi-libraries.md)                                                                  |
| Rust binaries           | Embedded cargo-auditable crate names, versions, sources and dependency edges                                                                 | Built-in static ELF/PE/thin or universal Mach-O/WebAssembly module inspection; [Rust binaries](../rust-binaries.md)                                              |
| LabVIEW artifacts       | RSRC container header, LabVIEW version, block inventory and section coding                                                                   | Built-in static RSRC parsing; [LabVIEW RSRC containers](../guides/native/labview-analysis.md)                                                                    |
| PE certificates         | Authenticode WIN_CERTIFICATE entries and PKCS#7 signer/X.509 identity fields                                                                 | Built-in static PE inspection; [PE certificates](../pe-certificates.md)                                                                                          |
| PE imports              | Import and delay-load DLL names, ordinals, IAT RVAs and pefile import hash                                                                   | Built-in static PE inspection; [PE imports](../pe-imports.md)                                                                                                    |
| MFC classes             | Class names, sizes, schema numbers, base classes, vftables and `Serialize` functions of static or DLL-linked MFC programs                    | Built-in static x86, x64 and ARM64 PE inspection; [MFC classes](../guides/native/mfc-classes.md)                                                                 |
| Windows shortcuts       | Shell Link target, arguments, working dir, ExtraData and Tracker droid facts                                                                 | Built-in static LNK inspection; [Windows shortcuts](../guides/native/windows-shortcut.md)                                                                        |
| Windows Prefetch        | Executable name, name hash, declared and observed size, run count and last-run presence; v17/v23 headers only                                | Built-in static header parsing; timestamp, volumes and read-ahead lists not decoded; [Windows Prefetch](../guides/native/windows-prefetch.md)                    |
| ELF notes               | PT_NOTE/SHT_NOTE owners, types, and supported note metadata                                                                                  | Built-in static ELF inspection; [ELF notes](../elf-notes.md)                                                                                                     |
| DWARF compile units     | Compile-unit name, directory, producer, language, and dwo_name                                                                               | Built-in static ELF, Mach-O, and PE inspection; [DWARF compile units](../guides/native/dwarf-units.md)                                                           |
| Delphi MAP files        | Public symbols, aliases, source lines and detailed segments by recorded coordinate                                                           | Built-in static RAD Studio-style UTF-8 MAP inspection; [Delphi MAP symbols and source lines](../guides/native/delphi-map.md)                                     |
| Native toolchains       | Nim, Zig, Haskell (GHC), OCaml, D and Fortran runtime markers with offsets; verdict, confidence and stated version                           | Built-in static ELF, PE and thin or universal Mach-O search; [native toolchains](../guides/native/native-toolchain.md)                                           |
| ELF dependencies        | DT_NEEDED, SONAME, RPATH/RUNPATH, GNU versions, and undefined imports                                                                        | Built-in static ELF inspection; [ELF dependencies](../elf-dependencies.md)                                                                                       |
| Binary hardening        | PIE, NX, RELRO, CFG and related header flags for ELF, PE and Mach-O                                                                          | Built-in static header inspection; [binary hardening](../binary-hardening.md)                                                                                    |
| Apple IPS crashes       | .ips metadata, threads, images, registers and documented crash classes                                                                       | Built-in static JSON inspection; [Apple IPS](../apple-ips.md)                                                                                                    |
| Apple privacy manifests | `PrivacyInfo.xcprivacy` keys, values and locations, and required-reason API imports without a declaration                                    | Built-in static plist and Mach-O parsing; calls without a C symbol stay open; [privacy manifests](../guides/apple/privacy-manifests.md)                          |
| Apple provisioning      | Profile signer, expiry, devices, certificates, entitlement allowlist and comparison with an app's signed entitlements                        | Built-in static CMS, plist and Mach-O parsing; signatures not verified; [provisioning profiles](../guides/apple/provisioning-profiles.md)                        |
| Linux kernel modules    | .modinfo, classic/extended version CRCs, exported strings, raw export-CRC table ranges/digests, this_module, and signature                   | Built-in static ELF inspection; [kernel modules](../kernel-modules.md)                                                                                           |
| Erlang BEAM             | IFF chunks, atoms, exports, imports, lambdas and the Code header                                                                             | Built-in static BEAM inspection; [Erlang BEAM](../erlang-beam.md)                                                                                                |
| Debian packages         | ar members, control identity and relationships, maintainer-script presence, data inventory                                                   | Built-in static `.deb` inspection; [Debian packages](../deb-package.md)                                                                                          |
| NuGet packages          | Package identity, dependency groups, license, repository and ZIP contents                                                                    | Built-in static .nupkg inspection; [NuGet packages](../guides/managed/nuget-nupkg.md)                                                                            |
| VS Code extensions      | Identity from both manifests, activation, contributes, native/wasm members and ZIP inventory                                                 | Built-in static .vsix inspection; [VS Code extensions](../guides/managed/vsix-package.md)                                                                        |
| OCI image layouts       | Layout version, index entries, image config, layers and blob digest verification                                                             | Built-in static directory inspection; [OCI image layouts](../guides/artifacts/oci-image-layout.md)                                                               |
| WASM artifact           | Validation, sections, exact import/export WAT forms and decoded WAT                                                                          | Caller-supplied [WABT](../guides/wasm/wasm-artifacts.md#configure-wabt); `inspect_wasm_artifact`                                                                 |
| YARA rule matches       | Matching rules, tags, metadata and string offsets from caller-supplied rule files                                                            | Caller-supplied yara 4.x or YARA-X `yr`; [YARA rule matches](../guides/native/yara-matches.md)                                                                   |
| EVM bytecode            | Dispatch selectors, byte offsets, inferred arguments and mutability                                                                          | Local raw/hex carrier on Linux x64; [offline EVM guide](../guides/evm/evm-bytecode.md)                                                                           |
| SQLite databases        | Tables, columns, indexes, views, triggers and selected ordinary-table rows                                                                   | Local database/WAL snapshot; REA on Node.js 24.x or 26.x (unavailable on 22.x)                                                                                   |
| Kubernetes audit logs   | Line, stage and verb totals, plus a bounded request sample joined by auditID                                                                 | Built-in static JSON-lines reader; no cluster contact; [Kubernetes audit logs](../guides/artifacts/kubernetes-audit-logs.md)                                     |
| Windows event logs      | Record inventory with chunk, offset, EventRecordID and record-header timestamps                                                              | Built-in static EVTX reader; [Windows event logs](../guides/data/evtx-archives.md)                                                                               |
| Saved .NET traces       | Recorded event identities, counts by provider, event headers and lost-event counts                                                           | Built-in static reader for NetTrace versions 4 and 5; [saved .NET traces](../guides/data/dotnet-traces.md)                                                       |
| Recorded Linux crashes  | Raw notes, every recorded thread's registers/signals and optional mapping candidates                                                         | Caller-supplied pwntools on Linux x64; optional GDB/pwndbg; [recorded crashes](../guides/native/recorded-crashes.md)                                             |
| JavaScript / Electron   | Modules, imports, source maps, routes, IPC, native add-ons, `rea audit-release-exposure`                                                     | [Host prerequisites](#host-compatibility) and [application analysis](../guides/javascript/javascript-application-workflows.md)                                   |
| Websites                | Page structure, scripts, network observations and requested screenshots                                                                      | A Chrome-family browser; [browser analysis](../guides/web/browser-observation.md)                                                                                |
| Saved network captures  | Requests, responses, exposed payloads and source locations                                                                                   | HAR or Fiddler Everywhere SAZ; mitmdump on Linux for native mitmproxy; [capture guide](../guides/web/web-network-captures.md)                                    |
| .NET assemblies         | Metadata, CIL instructions, declared native dependencies and build comparisons                                                               | None (static only); [managed-code guide](../guides/managed/managed-code-analysis.md)                                                                             |
| JVM classes, JARs, ZIPs | Reconstructed Java, explicit dependencies, source hashes and a durable manifest                                                              | Caller-supplied [Vineflower launcher and JDK](../guides/artifacts/jvm-analysis.md)                                                                               |
| Android APKs            | Manifest declarations, classes, decompiled methods and references                                                                            | Headless JADX and a full JDK on Linux/macOS/Windows x64; [Android guide](../guides/android/android-analysis.md)                                                  |
| HarmonyOS packages      | Package identification and component inventory for .hap, .hsp and .app packs                                                                 | Built-in static ZIP reader; [HarmonyOS packages](../guides/harmony/harmony-analysis.md)                                                                          |
| APK signatures          | v1/v2/v3/v3.1 signers, certificate fingerprints, key rotation and digest self-consistency                                                    | None (static only); `inspect_apk_signature`                                                                                                                      |
| Android devices         | Devices, packages, processes, logs, dumps, screen captures, and APK/file transfers                                                           | Caller-supplied adb (emulator or hardware); [ADB guide](../guides/android/adb-device-analysis.md)                                                                |
| JEB projects            | Engine-backed project units, artifact digests and type/method pseudo-code                                                                    | A caller-started JEB client serving MCP, selected with REA_JEB_MCP_URL; [JEB guide](../providers/jeb-analysis.md)                                                |
| Android resources       | Decoded manifest, string tables, locales and version facts                                                                                   | Caller-supplied Apktool launcher; [resource guide](../guides/android/apktool-resource-analysis.md)                                                               |
| Flutter apps            | Dart snapshot hash, per-ABI library digests and engine build provenance                                                                      | None (static APK parsing); [Flutter guide](../guides/android/flutter-analysis.md)                                                                                |
| Firmware                | Regions, extraction results and native-analysis handoffs                                                                                     | Bundled UEFI/NVAR; external Binwalk/Unblob on Linux; [firmware guide](../guides/firmware/firmware-analysis.md)                                                   |
| Recorded packets        | Selected fields, repeated values, filters and decode-as rules                                                                                | Linux: TShark 4.x or 5.x + prlimit; [capture guide](../guides/data/packet-captures.md)                                                                           |
| Packet summaries        | Endpoints, DNS, TLS SNI, protocol distribution and HTTP requests                                                                             | Caller-supplied tshark and capinfos on Linux (prlimit) or Windows; [pcap guide](../guides/data/pcap-analysis.md)                                                 |
| Recorded logic signals  | Decoder annotations, sample ranges and diagnostics                                                                                           | Linux: sigrok-cli 0.7.2 + prlimit; [signal recordings](../guides/signals/signal-recordings.md)                                                                   |
| Packages and resources  | File inventories, digests, plists, Apple bundle anatomy, CarPlay scene and entitlement detection, and extracted resources                    | [Artifact and JavaScript guide](../guides/javascript/javascript-artifact-reconstruction.md), [Apple applications](../guides/apple/apple-application-analysis.md) |
| Process behavior        | Terminal output, interactions, exit and filesystem observations, and run comparisons                                                         | Linux/macOS with a native PTY; [process capture](../guides/runtime/process-capture.md)                                                                           |
| Running programs        | Memory and registers at breakpoints, messages from caller-authored Frida scripts, and memory ranges saved for static analysis                | Frida; GDB or Rizin on Linux; Ghidra for saved ranges; [Frida](../guides/runtime/frida-instrumentation.md), [GDB/Rizin](../reverse-engineering-tools.md#gdb)     |
| PyInstaller executables | CArchive members, Python version, entry scripts and extracted bytecode                                                                       | None (static only); [Python packaged applications](../python-packaged-applications.md)                                                                           |
| Python wheels           | File name tags, METADATA and WHEEL fields, entry points, ZIP contents and per-member RECORD digest checks                                    | Built-in static .whl inspection; [Python wheel inspection](../guides/artifacts/python-wheel.md)                                                                  |
| Deno compile binaries   | Virtual files, entry point, recorded options, npm snapshot length                                                                            | None (static only); [Deno compile executables](../deno-standalone.md)                                                                                            |

Static JavaScript and .NET inspection read the supplied files without running
the application. Runtime capture runs or interacts with the selected target
using your user permissions; each runtime guide describes its effects.

For offline native-binary inspection, REA also supports caller-supplied GNU
objdump and Rizin. See the [reverse-engineering tools guide](../reverse-engineering-tools.md)
for provider setup, CLI commands, and Evidence limitations. REA does not install
or update either provider.

## Choosing a deep analysis provider

Native formats and host support vary by provider. See
[Hopper and Ghidra setup](../getting-started/installation.md#hopper), the
[IDA guide](../providers/ida-provider.md) (including an optional native MCP bridge), the
[Binary Ninja guide](../providers/binary-ninja.md), the
[Kuna decompiler guide](../kuna-provider.md), and
[experimental Windows Ghidra support](../providers/windows-ghidra-p0.md).
Ghidra also supports [16-bit DOS analysis](../providers/ghidra-dos.md).
For large binaries, raise the provider's startup deadline with
`REA_GHIDRA_STARTUP_TIMEOUT_MS` or `REA_HOPPER_STARTUP_TIMEOUT_MS`.
For provider selection, see the [CLI guide](../getting-started/cli.md#choose-a-provider).
Check [release availability](../getting-started/installation.md#released-package-and-main)
for features added since the latest npm release.
