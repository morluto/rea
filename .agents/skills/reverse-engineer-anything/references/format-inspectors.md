# Format inspectors

Read this page when the user supplies one local file whose format has a dedicated
inspector.

For an explicit local path, use a target-free inspector when one supports
the format. Check its tool schema and guide for inputs, prerequisites, and
Evidence limits. Use a summary and retained views for large results where
supported.

- WebAssembly with WABT. `inspect_wasm_artifact`.
  [WASM guide](https://github.com/morluto/rea/blob/main/docs/guides/wasm/wasm-artifacts.md).
- APK signing declarations. `inspect_apk_signature`.
  [APK signature guide](https://github.com/morluto/rea/blob/main/docs/apk-signature.md).
- EVM bytecode interface. `inspect_evm_interface`; raw, hex, or `solc-json`
  with an exact source unit, contract and creation or deployed kind.
  [EVM bytecode guide](https://github.com/morluto/rea/blob/main/docs/guides/evm/evm-bytecode.md).
- Solidity metadata comparison. `verify_solidity_metadata`.
  [metadata guide](https://github.com/morluto/rea/blob/main/docs/guides/evm/solidity-metadata.md).
- Solidity source lines for bytecode PCs. `map_solidity_source`.
  [source mapping guide](https://github.com/morluto/rea/blob/main/docs/guides/evm/solidity-metadata.md#map-bytecode-pcs-to-source).
- Solidity calldata, return, revert or log decoding with a local ABI.
  `decode_solidity_abi_payload`.
  [ABI payload guide](https://github.com/morluto/rea/blob/main/docs/guides/evm/solidity-abi-payloads.md).
- Go binaries. `inspect_go_binary`.
  [Go binary guide](https://github.com/morluto/rea/blob/main/docs/guides/native/go-binaries.md).
- Rust binaries. `inspect_rust_binary`.
  [Rust binary guide](https://github.com/morluto/rea/blob/main/docs/rust-binaries.md).
- UniFFI exports. `inspect_uniffi_library`.
  [UniFFI guide](https://github.com/morluto/rea/blob/main/docs/guides/native/uniffi-libraries.md).
- CUDA or HIP code objects. `inspect_gpu_code_objects`.
  [GPU code objects](https://github.com/morluto/rea/blob/main/docs/gpu-code-objects.md).
- GGUF, Safetensors or Safetensors shard indexes. `inspect_model_artifact`.
  [model file guide](https://github.com/morluto/rea/blob/main/docs/model-artifacts.md).
- Unity IL2CPP metadata. `inspect_il2cpp_metadata`.
  [IL2CPP metadata guide](https://github.com/morluto/rea/blob/main/docs/il2cpp-metadata.md).
- Maven or Gradle metadata. `inspect_maven_gradle_metadata`.
  [Maven and Gradle guide](https://github.com/morluto/rea/blob/main/docs/maven-gradle-metadata.md).
- PE tables and PE or ELF exports. `inspect_pe_certificates`, `inspect_pe_imports`, `inspect_pe_load_config`, `inspect_pe_resources`, `inspect_native_exports`.
  [certificates](https://github.com/morluto/rea/blob/main/docs/pe-certificates.md), [imports](https://github.com/morluto/rea/blob/main/docs/pe-imports.md), [load configuration](https://github.com/morluto/rea/blob/main/docs/pe-load-config.md).
- C++ classes and vftables in PE and ELF files, and MFC file formats. `inspect_cpp_classes`.
  [C++ class guide](https://github.com/morluto/rea/blob/main/docs/guides/native/cpp-classes.md).
- Windows shortcuts. `inspect_windows_shortcut`.
  [shortcut guide](https://github.com/morluto/rea/blob/main/docs/guides/native/windows-shortcut.md).
- ELF, PE or Mach-O hardening. `inspect_binary_hardening`. Use
  `inspect_signature` after opening a Mach-O to check hardened-runtime state.
  [hardening guide](https://github.com/morluto/rea/blob/main/docs/binary-hardening.md).
- ELF declarations. `inspect_elf_notes`, `inspect_elf_debug_link`, `inspect_elf_dependencies`, `inspect_elf_unwind_ranges`.
  [notes](https://github.com/morluto/rea/blob/main/docs/elf-notes.md), [debug files](https://github.com/morluto/rea/blob/main/docs/guides/native/elf-debug-link.md), [dependencies](https://github.com/morluto/rea/blob/main/docs/elf-dependencies.md), [unwind ranges](https://github.com/morluto/rea/blob/main/docs/guides/native/elf-unwind-ranges.md).
- DWARF compile units. `inspect_dwarf_units`.
  [DWARF guide](https://github.com/morluto/rea/blob/main/docs/guides/native/dwarf-units.md).
- Native initializers. `inspect_native_initializers`.
  [initializer guide](https://github.com/morluto/rea/blob/main/docs/guides/native/native-initializers.md).
- Apple crash reports. `inspect_apple_ips`.
  [Apple IPS guide](https://github.com/morluto/rea/blob/main/docs/apple-ips.md).
- Apple privacy manifests and required-reason APIs. `inspect_privacy_manifests`.
  [privacy manifests](https://github.com/morluto/rea/blob/main/docs/guides/apple/privacy-manifests.md).
- Apple provisioning profiles and signed entitlements. `inspect_provisioning_profile`.
  [provisioning profiles](https://github.com/morluto/rea/blob/main/docs/guides/apple/provisioning-profiles.md).
- Linux kernel modules and build configuration. `inspect_kernel_module`, `inspect_kernel_build_config`.
  [kernel modules](https://github.com/morluto/rea/blob/main/docs/kernel-modules.md), [kernel build config](https://github.com/morluto/rea/blob/main/docs/guides/native/kernel-build-config.md).
- Debian packages. `inspect_deb_package`.
  [Debian packages](native-and-artifacts.md#debian-packages).
- Python wheels. `inspect_python_wheel`.
  [Python wheels](native-and-artifacts.md#python-wheels).
- Language bytecode and packages. `inspect_python_pyc`, `inspect_erlang_beam`, `inspect_nuget_nupkg`, `inspect_vsix_package`.
  [pyc](https://github.com/morluto/rea/blob/main/docs/python-pyc.md), [BEAM](https://github.com/morluto/rea/blob/main/docs/erlang-beam.md), [NuGet](https://github.com/morluto/rea/blob/main/docs/guides/managed/nuget-nupkg.md), [VSIX](https://github.com/morluto/rea/blob/main/docs/guides/managed/vsix-package.md).
- YARA rules for a selected file. `inspect_yara_matches` with an installed YARA or YARA-X executable.
  [YARA guide](https://github.com/morluto/rea/blob/main/docs/guides/native/yara-matches.md).
- SQLite snapshot. `inspect_sqlite_database`.
  [SQLite guide](https://github.com/morluto/rea/blob/main/docs/guides/data/sqlite-databases.md).
- OCI image-layout directory. `inspect_oci_image_layout`.
  [OCI image layouts guide](https://github.com/morluto/rea/blob/main/docs/guides/artifacts/oci-image-layout.md).
- Offline ELF layout with pwntools. `inspect_binary_layout`.
  [offline binary guide](https://github.com/morluto/rea/blob/main/docs/guides/native/binary-diagnostics.md).
- Recorded ELF core. `inspect_recorded_crash`.
  [recorded crash guide](https://github.com/morluto/rea/blob/main/docs/guides/native/recorded-crashes.md).
