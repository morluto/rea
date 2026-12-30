# Documentation directory

Find an installation step, investigation guide, or contributor reference by task.
The [REA website](https://rea.tools/) has worked examples and product pages.

## Getting started

- [Installation and setup](getting-started/installation.md)
- [Supported targets and requirements](reference/supported-targets.md)
- [Windows portable preparation](getting-started/portable-windows.md)
- [Client configuration and troubleshooting](getting-started/client-configuration.md)
- [CLI and Evidence](getting-started/cli.md)
- [Guided MCP prompts and completion](getting-started/mcp-prompts.md)
- [A temporary MCP session](getting-started/temporary-mcp-session.md)

## Desktop applications

- [Desktop installation directories](desktop-applications.md)
- [Desktop application capture](desktop-application-capture.md)
- [Desktop application state](desktop-application-state.md)
- [Desktop application tasks](desktop-application-tasks.md)
- [Desktop application export](desktop-application-export.md)
- [Desktop build computer](desktop-build-computer.md)
- [Desktop build witness](desktop-build-witness.md)

## Agent environments

- [Build RL environments with REA](agent-environments-quickstart.md)
- [Agent environments from recorded captures](agent-environments.md)

## Native binaries

- [Native binary investigation](guides/native/native-investigation.md)
- [Differential verification with an external oracle](guides/native/differential-verification-with-external-oracle.md)
- [Go binary build metadata](guides/native/go-binaries.md)
- [DWARF compile units](guides/native/dwarf-units.md)
- [Delphi MAP symbols and source lines](guides/native/delphi-map.md)
- [Native toolchain identification](guides/native/native-toolchain.md)
- [Offline binary diagnostics](guides/native/binary-diagnostics.md)
- [YARA rule matches](guides/native/yara-matches.md)
- [ELF separate debug files](guides/native/elf-debug-link.md)
- [ELF and Mach-O initializer functions](guides/native/native-initializers.md)
- [ELF unwind function ranges](guides/native/elf-unwind-ranges.md)
- [Mach-O function starts and data in code](guides/native/macho-function-starts.md)
- [Linux kernel build config](guides/native/kernel-build-config.md)
- [Recorded crash evidence](guides/native/recorded-crashes.md)
- [Windows Shell Link shortcuts](guides/native/windows-shortcut.md)
- [UniFFI libraries](guides/native/uniffi-libraries.md)
- [Acquired NTFS metadata](guides/native/ntfs-metadata.md)
- [Windows Prefetch files](guides/native/windows-prefetch.md)
- [Binary hardening](binary-hardening.md)
- [ELF note tables](elf-notes.md)
- [ELF dependency tables](elf-dependencies.md)
- [Linux kernel modules](kernel-modules.md)
- [PE Authenticode certificate tables](pe-certificates.md)
- [PE import and delay-load tables](pe-imports.md)
- [PE TLS callbacks and load configuration](pe-load-config.md)
- [PE exception-directory function ranges](guides/native/pe-unwind-ranges.md)
- [C++ and MFC classes in programs and libraries](guides/native/cpp-classes.md)
- [PE overlay](guides/native/pe-overlay.md)
- [Qt resources](guides/native/qt-resources.md)
- [Amiga Hunk executables](guides/native/amiga-hunk-executables.md)
- [Match native functions across builds](native-function-matching.md)
- [Rust binary dependency metadata](rust-binaries.md)
- [LabVIEW RSRC containers](guides/native/labview-analysis.md)
- [Static CUDA and HIP code objects](gpu-code-objects.md)

## JavaScript and Electron

- [JavaScript Application Graph](guides/javascript/javascript-application-graph.md)
- [Cross-layer JavaScript application workflows](guides/javascript/javascript-application-workflows.md)
- [JavaScript artifact reconstruction](guides/javascript/javascript-artifact-reconstruction.md)
- [JavaScript source recovery](guides/javascript/javascript-recovery.md)
- [Passive Node and Electron runtime observation](guides/javascript/javascript-runtime-observation.md)
- [JavaScript static/runtime reconciliation](guides/javascript/javascript-runtime-reconciliation.md)
- [Electron file-page observation](guides/javascript/electron-observation.md)
- [V8 code cache inspection](guides/javascript/v8-code-cache.md)
- [Electron fuse state](electron-fuses.md)
- [Static JavaScript route inventory](javascript-route-inventory.md)
- [Bun standalone executables](bun-standalone.md)
- [Deno compile executables](deno-standalone.md)
- [Node.js single executable applications](node-sea.md)

## Browser and captured websites

- [Website observation with CDP](guides/web/browser-observation.md)
- [Browser scenario contract](guides/web/browser-scenario-contract.md)
- [Website runtime source attribution](guides/web/web-runtime.md)
- [Historical web network captures](guides/web/web-network-captures.md)
- [HTTP/3 capture lab](http3-capture-lab.md)
- [Captured website source locations](guides/web/web-source-location.md)
- [Captured website module relationships](guides/web/website-module-trace.md)
- [Captured website scripts and static JavaScript analysis](guides/web/website-script-export.md)
- [Offline Playwright traces](playwright-traces.md)

## Android applications

- [Static Android APK analysis](guides/android/android-analysis.md)
- [Apktool resource decoding](guides/android/apktool-resource-analysis.md)
- [ADB device inspection and acquisition](guides/android/adb-device-analysis.md)
- [Flutter build identification](guides/android/flutter-analysis.md)
- [Android boot and vendor_boot images](android-boot-image.md)
- [Android DTBO partition images](android-dtbo.md)
- [APK signature schemes](apk-signature.md)

## Apple applications

- [Apple Application Inventory Projection](guides/apple/apple-application-analysis.md)
- [Apple IPS crash reports](apple-ips.md)
- [Apple privacy manifests](guides/apple/privacy-manifests.md)
- [Apple provisioning profiles](guides/apple/provisioning-profiles.md)
- [Classic Mac OS PEF containers](guides/apple/pef-containers.md)

## .NET assemblies

- [Managed-code analysis](guides/managed/managed-code-analysis.md)
- [NuGet packages](guides/managed/nuget-nupkg.md)
- [VS Code extension packages](guides/managed/vsix-package.md)
- [.NET resource sets](guides/managed/dotnet-resources.md)
- [WPF BAML documents](guides/managed/baml.md)
- [Protobuf descriptors in .NET assemblies](guides/managed/protobuf-descriptors.md)
- [Feature inventory of .NET assemblies](guides/managed/feature-inventory.md)
- [.NET single-file bundles](dotnet-bundles.md)
- [IL2CPP metadata](il2cpp-metadata.md)

## Firmware

- [Firmware analysis](guides/firmware/firmware-analysis.md)
- [Firmware interrupt and trap vector tables](guides/firmware/firmware-vector-tables.md)
- [Firmware CPU and load-base candidates](guides/firmware/firmware-architecture-candidates.md)
- [Firmware MMIO access disassembly](guides/firmware/firmware-mmio.md)
- [Non-MMIO hardware instruction channels](guides/firmware/hardware-instruction-channels.md)
- [Android OTA update payloads](guides/firmware/android-ota-payload.md)
- [Android Verified Boot vbmeta images](guides/firmware/android-vbmeta.md)
- [Android sparse images](guides/firmware/android-sparse-image.md)
- [UBI images](guides/firmware/ubi-images.md)
- [Linux romfs images](guides/firmware/romfs-images.md)
- [ext4 images](guides/firmware/ext4-images.md)
- [EROFS images](guides/firmware/erofs-images.md)
- [Flattened devicetree inspection](devicetree.md)
- [ESP flash images](esp-flash-image.md)
- [ESP-IDF NVS partitions](guides/firmware/esp-nvs.md)
- [ESP images](esp-image.md)
- [U-Boot FIT images](fit-images.md)
- [Flash SWF files](guides/artifacts/swf-artifacts.md)
- [Qualcomm MBN images](guides/firmware/qualcomm-mbn-images.md)
- [Image4 containers](guides/apple/image4-containers.md)
- [MCUboot images](guides/firmware/mcuboot-images.md)
- [Intel HEX and S-record images](hex-records.md)
- [UF2 and DfuSe images](uf2-dfuse.md)
- [U-Boot legacy uImage containers](uimage.md)
- [uClinux bFLT flat executables](bflt-executables.md)
- [Structured raster discovery and export](guides/firmware/structured-raster-discovery.md)
- [Experimental explicit-layout raster preview](guides/firmware/raw-raster-preview.md)

## HarmonyOS packages

- [Static HarmonyOS package inventory](guides/harmony/harmony-analysis.md)

<a id="additional-guides"></a>

## Packages and metadata

- [Offline API contract inventory](api-contracts.md)
- [CycloneDX dependencies](guides/native/cyclonedx-view.md)
- [Export Java source with Vineflower](guides/artifacts/jvm-analysis.md)
- [Maven POM and Gradle module metadata](maven-gradle-metadata.md)
- [OCI image layouts](guides/artifacts/oci-image-layout.md)
- [Release exposure](release-exposure.md)
- [Model file declarations](model-artifacts.md)
- [Python packaged applications](python-packaged-applications.md)
- [Debian package inspection](deb-package.md)
- [CPython pyc inspection](python-pyc.md)
- [Python wheel inspection](guides/artifacts/python-wheel.md)
- [Reconstruct source for one JVM class](guides/artifacts/jvm-selected-class.md)
- [Lua precompiled chunks](guides/artifacts/lua-bytecode.md)
- [Minecraft region files](guides/artifacts/anvil-regions.md)
- [Erlang BEAM files](erlang-beam.md)
- [Godot PCK archives](godot-pck.md)
- [Java Card CAP files](guides/artifacts/java-card-cap.md)
- [Ren'Py archives](guides/artifacts/renpy-archives.md)
- [UnityFS AssetBundle archives](unityfs.md)
- [iNES containers](ines-containers.md)
- [Game Boy ROMs](guides/firmware/game-boy-roms.md)
- [Game Boy Advance ROMs](guides/firmware/gba-roms.md)
- [Nintendo DS ROMs](guides/firmware/nds-roms.md)
- [Sega Mega Drive ROMs](guides/firmware/mega-drive-roms.md)
- [Nintendo 64 ROMs](guides/firmware/n64-roms.md)
- [PlayStation executables](guides/firmware/psx-exe.md)
- [WeChat mini-program wxapkg archives](wxapkg.md)
- [macOS flat installer packages](macos-pkg.md)
- [ISO 9660 disc images](guides/firmware/iso9660-images.md)
- [tar and gzip-compressed tar archives](tar-archives.md)
- [Unix ar archives](guides/artifacts/ar-archives.md)
- [Java runtime images (jimage)](guides/artifacts/jimage-runtime-images.md)
- [MetaTrader compiled programs (EX4 and EX5)](guides/artifacts/mql-programs.md)
- [Nintendo Switch NSO and NRO executables](guides/firmware/switch-executables.md)
- [GPU asset headers: DDS, GLB, KTX and KTX2](gpu-asset-headers.md)
- [Media asset headers: Ogg Opus, RIFF/XMA2, Bink 2 and Vulkan pipeline cache](media-asset-headers.md)

## WebAssembly

- [Offline WebAssembly artifacts](guides/wasm/wasm-artifacts.md)

## EVM contracts

- [Offline EVM bytecode](guides/evm/evm-bytecode.md)
- [Solidity metadata verification](guides/evm/solidity-metadata.md)
- [Solidity ABI payload decoding](guides/evm/solidity-abi-payloads.md)

## Databases and recorded packets

- [SQLite database snapshots](guides/data/sqlite-databases.md)
- [Recorded packet capture inspection](guides/data/packet-captures.md)
- [Packet capture summaries](guides/data/pcap-analysis.md)
- [Offline Cargo manifests](guides/data/cargo-manifests.md)
- [Offline Windows event logs](guides/data/evtx-archives.md)
- [Saved .NET traces](guides/data/dotnet-traces.md)

## Audit logs

- [Kubernetes audit logs](guides/artifacts/kubernetes-audit-logs.md)
- [Linux auditd logs](guides/artifacts/linux-auditd-logs.md)

## Process capture and instrumentation

- [Process capture](guides/runtime/process-capture.md)
- [Frida instrumentation](guides/runtime/frida-instrumentation.md)

## Provider setup and formats

- [Ghidra provider semantics](providers/ghidra-provider.md)
- [DOS MZ and COM analysis with Ghidra](providers/ghidra-dos.md)
- [Optional NativeAOT metadata recovery](providers/ghidra-nativeaot.md)
- [MIPS ELF analysis through Ghidra](providers/ghidra-mips.md)
- [PSP static ELF analysis through Ghidra](providers/ghidra-psp.md)
- [RISC-V ELF analysis through Ghidra](providers/ghidra-riscv.md)
- [32-bit ARM (armhf) analysis through Ghidra](providers/ghidra-arm.md)
- [Windows Ghidra P0](providers/windows-ghidra-p0.md)
- [Headerless raw-binary analysis with Ghidra](providers/raw-binary.md)
- [Mach-O dSYM companion](providers/dsym.md)
- [IDA provider](providers/ida-provider.md)
- [Binary Ninja provider](providers/binary-ninja.md)
- [JEB instrumentation and analysis](providers/jeb-analysis.md)
- [GameCube DOL analysis through Ghidra](ghidra-dol.md)
- [PowerPC ELF analysis through Ghidra](ghidra-ppc.md)
- [Kuna provider](kuna-provider.md)
- [Reverse-engineering tool integrations](reverse-engineering-tools.md)

## Contracts and evidence

- [MCP runtime contracts](reference/mcp-contracts.md)
- [Target failures](reference/target-failures.md)
- [Directory identity](reference/directory-identity.md)
- [Reconstruction obligation ledgers](reference/reconstruction-obligation-ledgers.md)
- [Reconstruction coverage](reconstruction-coverage.md)
- [How REA records evidence](rea-guide.md)

## Development and verification

- [Documentation ownership and authoring](development/documentation.md)
- [Settings and recovery](reference/limits-and-recovery.md)
- [REA limit inventory](reference/rea-limit-inventory.md)
- [MCP tool design](development/tool-design.md)
- [Adding an artifact format](development/artifact-formats.md)
- [Testing REA](development/testing.md)
- [Client and agent verification](development/client-verification.md)
- [Reconstruction readiness conformance](development/reconstruction-readiness.md)
- [Releasing REA](development/releasing.md)
- [Testing lanes and provider verification](testing-lanes.md)
- [Measure MCP catalog costs in Codex](mcp-catalog-evaluation.md)
- [Static analysis in GitHub Actions](ci-analysis.md)

## Release migrations

- [Upgrading from REA 6.1 to 6.2](migrations/migration-6.2.md)

## Signal recordings

- [Recorded signal inspection](guides/signals/signal-recordings.md)

<a id="machine-owned-documentation"></a>

## Generated files and release records

| Path                                      | Owner and update command                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `public/product-catalog.json`             | Ignored contract projection; `npm run docs:generate`                                                    |
| `verification/managed-conformance-*.json` | Ignored managed conformance projections; `npm run evidence:generate`                                    |
| `error-contract.schema.json`              | Tracked schema from contracts; `npm run docs:error-schema`                                              |
| `user-visible-errors.csv`                 | Generated error code and category per domain and provider-owned error case; `npm run docs:error-schema` |
| `releases/<version>.contributions.json`   | Durable release contribution record; follow the [release guide](development/releasing.md)               |

Regenerate catalogs and Evidence projections from their canonical source.
Release records preserve the exact commit messages and references for each release.
Guides share authored images in `assets/`.
