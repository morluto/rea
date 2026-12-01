// Authored guide ownership: physical sources and stable public routes.
export const documentationSections = [
  {
    text: "Getting started",
    items: [
      {
        text: "Installation and setup",
        source: "getting-started/installation.md",
        route: "/installation",
      },
      {
        text: "Supported targets and requirements",
        source: "reference/supported-targets.md",
        route: "/supported-targets",
      },
      {
        text: "Client configuration and troubleshooting",
        source: "getting-started/client-configuration.md",
        route: "/client-configuration",
      },
      {
        text: "CLI and Evidence",
        source: "getting-started/cli.md",
        route: "/cli",
      },
      {
        text: "Guided MCP prompts and completion",
        source: "getting-started/mcp-prompts.md",
        route: "/mcp-prompts",
      },
    ],
  },
  {
    text: "Desktop applications",
    items: [
      {
        text: "Desktop installation directories",
        source: "desktop-applications.md",
        route: "/desktop-applications",
      },
      {
        text: "Desktop application capture",
        source: "desktop-application-capture.md",
        route: "/desktop-application-capture",
      },
      {
        text: "Desktop application state",
        source: "desktop-application-state.md",
        route: "/desktop-application-state",
      },
      {
        text: "Desktop application tasks",
        source: "desktop-application-tasks.md",
        route: "/desktop-application-tasks",
      },
      {
        text: "Desktop application export",
        source: "desktop-application-export.md",
        route: "/desktop-application-export",
      },
      {
        text: "Desktop build computer",
        source: "desktop-build-computer.md",
        route: "/desktop-build-computer",
      },
      {
        text: "Desktop build witness",
        source: "desktop-build-witness.md",
        route: "/desktop-build-witness",
      },
    ],
  },
  {
    text: "Agent environments",
    items: [
      {
        text: "Build RL environments with REA",
        source: "agent-environments-quickstart.md",
        route: "/agent-environments-quickstart",
      },
      {
        text: "Agent environments from recorded captures",
        source: "agent-environments.md",
        route: "/agent-environments",
      },
    ],
  },
  {
    text: "Native binaries",
    items: [
      {
        text: "Native binary investigation",
        source: "guides/native/native-investigation.md",
        route: "/native-investigation",
      },
      {
        text: "Go binary build metadata",
        source: "guides/native/go-binaries.md",
        route: "/go-binaries",
      },
      {
        text: "DWARF compile units",
        source: "guides/native/dwarf-units.md",
        route: "/dwarf-units",
      },
      {
        text: "Offline binary diagnostics",
        source: "guides/native/binary-diagnostics.md",
        route: "/binary-diagnostics",
      },
      {
        text: "YARA rule matches",
        source: "guides/native/yara-matches.md",
        route: "/yara-matches",
      },
      {
        text: "ELF separate debug files",
        source: "guides/native/elf-debug-link.md",
        route: "/elf-debug-link",
      },
      {
        text: "ELF and Mach-O initializer functions",
        source: "guides/native/native-initializers.md",
        route: "/native-initializers",
      },
      {
        text: "ELF unwind function ranges",
        source: "guides/native/elf-unwind-ranges.md",
        route: "/elf-unwind-ranges",
      },
      {
        text: "Mach-O function starts",
        source: "guides/native/macho-function-starts.md",
        route: "/macho-function-starts",
      },
      {
        text: "Linux kernel build config",
        source: "guides/native/kernel-build-config.md",
        route: "/kernel-build-config",
      },
      {
        text: "Recorded crash evidence",
        source: "guides/native/recorded-crashes.md",
        route: "/recorded-crashes",
      },
      {
        text: "Windows Shell Link shortcuts",
        source: "guides/native/windows-shortcut.md",
        route: "/windows-shortcut",
      },
      {
        text: "Acquired NTFS metadata",
        source: "guides/native/ntfs-metadata.md",
        route: "/ntfs-metadata",
      },
      {
        text: "Binary hardening",
        source: "binary-hardening.md",
        route: "/binary-hardening",
      },
      {
        text: "ELF note tables",
        source: "elf-notes.md",
        route: "/elf-notes",
      },
      {
        text: "ELF dependency tables",
        source: "elf-dependencies.md",
        route: "/elf-dependencies",
      },
      {
        text: "Linux kernel modules",
        source: "kernel-modules.md",
        route: "/kernel-modules",
      },
      {
        text: "PE Authenticode certificate tables",
        source: "pe-certificates.md",
        route: "/pe-certificates",
      },
      {
        text: "PE import and delay-load tables",
        source: "pe-imports.md",
        route: "/pe-imports",
      },
      {
        text: "PE TLS callbacks and load configuration",
        source: "pe-load-config.md",
        route: "/pe-load-config",
      },
      {
        text: "PE x64 exception-directory function ranges",
        source: "guides/native/pe-unwind-ranges.md",
        route: "/pe-unwind-ranges",
      },
      {
        text: "PE overlay",
        source: "guides/native/pe-overlay.md",
        route: "/pe-overlay",
      },
      {
        text: "Match native functions across builds",
        source: "native-function-matching.md",
        route: "/native-function-matching",
      },
      {
        text: "Rust binary dependency metadata",
        source: "rust-binaries.md",
        route: "/rust-binaries",
      },
      {
        text: "LabVIEW RSRC containers",
        source: "guides/native/labview-analysis.md",
        route: "/labview-analysis",
      },
      {
        text: "Static CUDA and HIP code objects",
        source: "gpu-code-objects.md",
        route: "/gpu-code-objects",
      },
    ],
  },
  {
    text: "JavaScript and Electron",
    items: [
      {
        text: "JavaScript Application Graph",
        source: "guides/javascript/javascript-application-graph.md",
        route: "/javascript-application-graph",
      },
      {
        text: "Cross-layer JavaScript application workflows",
        source: "guides/javascript/javascript-application-workflows.md",
        route: "/javascript-application-workflows",
      },
      {
        text: "JavaScript artifact reconstruction",
        source: "guides/javascript/javascript-artifact-reconstruction.md",
        route: "/javascript-artifact-reconstruction",
      },
      {
        text: "JavaScript source recovery",
        source: "guides/javascript/javascript-recovery.md",
        route: "/javascript-recovery",
      },
      {
        text: "Passive Node and Electron runtime observation",
        source: "guides/javascript/javascript-runtime-observation.md",
        route: "/javascript-runtime-observation",
      },
      {
        text: "JavaScript static/runtime reconciliation",
        source: "guides/javascript/javascript-runtime-reconciliation.md",
        route: "/javascript-runtime-reconciliation",
      },
      {
        text: "Electron file-page observation",
        source: "guides/javascript/electron-observation.md",
        route: "/electron-observation",
      },
      {
        text: "V8 code cache inspection",
        source: "guides/javascript/v8-code-cache.md",
        route: "/v8-code-cache",
      },
      {
        text: "Electron fuse state",
        source: "electron-fuses.md",
        route: "/electron-fuses",
      },
      {
        text: "Static JavaScript route inventory",
        source: "javascript-route-inventory.md",
        route: "/javascript-route-inventory",
      },
      {
        text: "Bun standalone executables",
        source: "bun-standalone.md",
        route: "/bun-standalone",
      },
      {
        text: "Deno compile executables",
        source: "deno-standalone.md",
        route: "/deno-standalone",
      },
      {
        text: "Node.js single executable applications",
        source: "node-sea.md",
        route: "/node-sea",
      },
    ],
  },
  {
    text: "Browser and captured websites",
    items: [
      {
        text: "Website observation with CDP",
        source: "guides/web/browser-observation.md",
        route: "/browser-observation",
      },
      {
        text: "Browser scenario contract",
        source: "guides/web/browser-scenario-contract.md",
        route: "/browser-scenario-contract",
      },
      {
        text: "Website runtime source attribution",
        source: "guides/web/web-runtime.md",
        route: "/web-runtime",
      },
      {
        text: "Historical web network captures",
        source: "guides/web/web-network-captures.md",
        route: "/web-network-captures",
      },
      {
        text: "HTTP/3 capture lab",
        source: "http3-capture-lab.md",
        route: "/http3-capture-lab",
      },
      {
        text: "Captured website source locations",
        source: "guides/web/web-source-location.md",
        route: "/web-source-location",
      },
      {
        text: "Captured website module relationships",
        source: "guides/web/website-module-trace.md",
        route: "/website-module-trace",
      },
      {
        text: "Captured website scripts and static JavaScript analysis",
        source: "guides/web/website-script-export.md",
        route: "/website-script-export",
      },
      {
        text: "Offline Playwright traces",
        source: "playwright-traces.md",
        route: "/playwright-traces",
      },
    ],
  },
  {
    text: "Android applications",
    items: [
      {
        text: "Static Android APK analysis",
        source: "guides/android/android-analysis.md",
        route: "/android-analysis",
      },
      {
        text: "Apktool resource decoding",
        source: "guides/android/apktool-resource-analysis.md",
        route: "/apktool-resource-analysis",
      },
      {
        text: "ADB device inspection and acquisition",
        source: "guides/android/adb-device-analysis.md",
        route: "/adb-device-analysis",
      },
      {
        text: "Flutter build identification",
        source: "guides/android/flutter-analysis.md",
        route: "/flutter-analysis",
      },
      {
        text: "Android boot and vendor_boot images",
        source: "android-boot-image.md",
        route: "/android-boot-image",
      },
      {
        text: "Android DTBO partition images",
        source: "android-dtbo.md",
        route: "/android-dtbo",
      },
      {
        text: "APK signature schemes",
        source: "apk-signature.md",
        route: "/apk-signature",
      },
    ],
  },
  {
    text: "Apple applications",
    items: [
      {
        text: "Apple Application Inventory Projection",
        source: "guides/apple/apple-application-analysis.md",
        route: "/apple-application-analysis",
      },
      {
        text: "Apple IPS crash reports",
        source: "apple-ips.md",
        route: "/apple-ips",
      },
    ],
  },
  {
    text: ".NET assemblies",
    items: [
      {
        text: "Managed-code analysis",
        source: "guides/managed/managed-code-analysis.md",
        route: "/managed-code-analysis",
      },
      {
        text: "NuGet packages",
        source: "guides/managed/nuget-nupkg.md",
        route: "/nuget-nupkg",
      },
      {
        text: "VS Code extension packages",
        source: "guides/managed/vsix-package.md",
        route: "/vsix-package",
      },
      {
        text: ".NET single-file bundles",
        source: "dotnet-bundles.md",
        route: "/dotnet-bundles",
      },
      {
        text: "IL2CPP metadata",
        source: "il2cpp-metadata.md",
        route: "/il2cpp-metadata",
      },
    ],
  },
  {
    text: "Firmware",
    items: [
      {
        text: "Firmware analysis",
        source: "guides/firmware/firmware-analysis.md",
        route: "/firmware-analysis",
      },
      {
        text: "Firmware interrupt and trap vector tables",
        source: "guides/firmware/firmware-vector-tables.md",
        route: "/firmware-vector-tables",
      },
      {
        text: "Structured raster discovery and export",
        source: "guides/firmware/structured-raster-discovery.md",
        route: "/structured-raster-discovery",
      },
      {
        text: "Experimental raw raster preview",
        source: "guides/firmware/raw-raster-preview.md",
        route: "/raw-raster-preview",
      },
      {
        text: "Android OTA update payloads",
        source: "guides/firmware/android-ota-payload.md",
        route: "/android-ota-payload",
      },
      {
        text: "Android Verified Boot vbmeta images",
        source: "guides/firmware/android-vbmeta.md",
        route: "/android-vbmeta",
      },
      {
        text: "Android sparse images",
        source: "guides/firmware/android-sparse-image.md",
        route: "/android-sparse-image",
      },
      {
        text: "UBI images",
        source: "guides/firmware/ubi-images.md",
        route: "/ubi-images",
      },
      {
        text: "Flattened devicetree inspection",
        source: "devicetree.md",
        route: "/devicetree",
      },
      {
        text: "ESP flash images",
        source: "esp-flash-image.md",
        route: "/esp-flash-image",
      },
      {
        text: "ESP-IDF NVS partitions",
        source: "guides/firmware/esp-nvs.md",
        route: "/esp-nvs",
      },
      {
        text: "ESP images",
        source: "esp-image.md",
        route: "/esp-image",
      },
      {
        text: "U-Boot FIT images",
        source: "fit-images.md",
        route: "/fit-images",
      },
      {
        text: "Qualcomm MBN images",
        source: "guides/firmware/qualcomm-mbn-images.md",
        route: "/qualcomm-mbn-images",
      },
      {
        text: "Image4 containers",
        source: "guides/apple/image4-containers.md",
        route: "/image4-containers",
      },
      {
        text: "Intel HEX and S-record images",
        source: "hex-records.md",
        route: "/hex-records",
      },
      {
        text: "UF2 and DfuSe images",
        source: "uf2-dfuse.md",
        route: "/uf2-dfuse",
      },
      {
        text: "U-Boot legacy uImage containers",
        source: "uimage.md",
        route: "/uimage",
      },
      {
        text: "uClinux bFLT flat executables",
        source: "bflt-executables.md",
        route: "/bflt-executables",
      },
    ],
  },
  {
    text: "Container images",
    items: [
      {
        text: "OCI image layouts",
        source: "guides/artifacts/oci-image-layout.md",
        route: "/oci-image-layout",
      },
    ],
  },
  {
    text: "Audit logs",
    items: [
      {
        text: "Kubernetes audit logs",
        source: "guides/artifacts/kubernetes-audit-logs.md",
        route: "/kubernetes-audit-logs",
      },
    ],
  },
  {
    text: "HarmonyOS packages",
    items: [
      {
        text: "Static HarmonyOS package inventory",
        source: "guides/harmony/harmony-analysis.md",
        route: "/harmony-analysis",
      },
    ],
  },
  {
    text: "Packages and metadata",
    items: [
      {
        text: "Offline API contract inventory",
        source: "api-contracts.md",
        route: "/api-contracts",
      },
      {
        text: "CycloneDX dependencies",
        source: "guides/native/cyclonedx-view.md",
        route: "/cyclonedx-view",
      },
      {
        text: "Maven POM and Gradle module metadata",
        source: "maven-gradle-metadata.md",
        route: "/maven-gradle-metadata",
      },
      {
        text: "Release exposure",
        source: "release-exposure.md",
        route: "/release-exposure",
      },
      {
        text: "Model file declarations",
        source: "model-artifacts.md",
        route: "/model-artifacts",
      },
      {
        text: "Python packaged applications",
        source: "python-packaged-applications.md",
        route: "/python-packaged-applications",
      },
      {
        text: "Debian package inspection",
        source: "deb-package.md",
        route: "/deb-package",
      },
      {
        text: "CPython pyc inspection",
        source: "python-pyc.md",
        route: "/python-pyc",
      },
      {
        text: "Erlang BEAM files",
        source: "erlang-beam.md",
        route: "/erlang-beam",
      },
      {
        text: "Godot PCK archives",
        source: "godot-pck.md",
        route: "/godot-pck",
      },
      {
        text: "UnityFS AssetBundle archives",
        source: "unityfs.md",
        route: "/unityfs",
      },
      {
        text: "iNES containers",
        source: "ines-containers.md",
        route: "/ines-containers",
      },
      {
        text: "Nintendo DS ROMs",
        source: "guides/firmware/nds-roms.md",
        route: "/nds-roms",
      },
      {
        text: "Sega Mega Drive ROMs",
        source: "guides/firmware/mega-drive-roms.md",
        route: "/mega-drive-roms",
      },
      {
        text: "Nintendo 64 ROMs",
        source: "guides/firmware/n64-roms.md",
        route: "/n64-roms",
      },
      {
        text: "Flash SWF files",
        source: "guides/artifacts/swf-artifacts.md",
        route: "/swf-artifacts",
      },
      {
        text: "Unix ar archives",
        source: "guides/artifacts/ar-archives.md",
        route: "/ar-archives",
      },
      {
        text: "WeChat mini-program wxapkg archives",
        source: "wxapkg.md",
        route: "/wxapkg",
      },
      {
        text: "macOS flat installer packages",
        source: "macos-pkg.md",
        route: "/macos-pkg",
      },
      {
        text: "ISO 9660 disc images",
        source: "guides/firmware/iso9660-images.md",
        route: "/iso9660-images",
      },
      {
        text: "tar and gzip-compressed tar archives",
        source: "tar-archives.md",
        route: "/tar-archives",
      },
      {
        text: "Nintendo Switch NSO and NRO executables",
        source: "guides/firmware/switch-executables.md",
        route: "/switch-executables",
      },
      {
        text: "GPU asset headers: DDS, GLB, KTX and KTX2",
        source: "gpu-asset-headers.md",
        route: "/gpu-asset-headers",
      },
      {
        text: "Media and cache asset headers: Ogg Opus, RIFF/XMA2, Bink 2 and Vulkan pipeline caches",
        source: "media-asset-headers.md",
        route: "/media-asset-headers",
      },
    ],
  },
  {
    text: "WebAssembly",
    items: [
      {
        text: "Offline WebAssembly artifacts",
        source: "guides/wasm/wasm-artifacts.md",
        route: "/wasm-artifacts",
      },
    ],
  },
  {
    text: "EVM contracts",
    items: [
      {
        text: "Offline EVM bytecode",
        source: "guides/evm/evm-bytecode.md",
        route: "/evm-bytecode",
      },
    ],
  },
  {
    text: "Databases and recorded packets",
    items: [
      {
        text: "SQLite database snapshots",
        source: "guides/data/sqlite-databases.md",
        route: "/sqlite-databases",
      },
      {
        text: "Recorded packet capture inspection",
        source: "guides/data/packet-captures.md",
        route: "/packet-captures",
      },
      {
        text: "Packet capture summaries",
        source: "guides/data/pcap-analysis.md",
        route: "/pcap-analysis",
      },
      {
        text: "Offline Windows event logs",
        source: "guides/data/evtx-archives.md",
        route: "/evtx-archives",
      },
    ],
  },
  {
    text: "Process capture and instrumentation",
    items: [
      {
        text: "Process capture",
        source: "guides/runtime/process-capture.md",
        route: "/process-capture",
      },
      {
        text: "Frida instrumentation",
        source: "guides/runtime/frida-instrumentation.md",
        route: "/frida-instrumentation",
      },
    ],
  },
  {
    text: "Provider setup and formats",
    items: [
      {
        text: "Ghidra provider semantics",
        source: "providers/ghidra-provider.md",
        route: "/ghidra-provider",
      },
      {
        text: "DOS MZ and COM analysis with Ghidra",
        source: "providers/ghidra-dos.md",
        route: "/ghidra-dos",
      },
      {
        text: "Optional NativeAOT metadata recovery",
        source: "providers/ghidra-nativeaot.md",
        route: "/ghidra-nativeaot",
      },
      {
        text: "MIPS ELF analysis through Ghidra",
        source: "providers/ghidra-mips.md",
        route: "/ghidra-mips",
      },
      {
        text: "PSP static ELF analysis through Ghidra",
        source: "providers/ghidra-psp.md",
        route: "/ghidra-psp",
      },
      {
        text: "RISC-V ELF analysis through Ghidra",
        source: "providers/ghidra-riscv.md",
        route: "/ghidra-riscv",
      },
      {
        text: "Windows Ghidra P0",
        source: "providers/windows-ghidra-p0.md",
        route: "/windows-ghidra-p0",
      },
      {
        text: "Headerless raw-binary analysis with Ghidra",
        source: "providers/raw-binary.md",
        route: "/raw-binary",
      },
      {
        text: "IDA provider",
        source: "providers/ida-provider.md",
        route: "/ida-provider",
      },
      {
        text: "JEB instrumentation and analysis",
        source: "providers/jeb-analysis.md",
        route: "/jeb-analysis",
      },
      {
        text: "GameCube DOL analysis through Ghidra",
        source: "ghidra-dol.md",
        route: "/ghidra-dol",
      },
      {
        text: "PowerPC ELF analysis through Ghidra",
        source: "ghidra-ppc.md",
        route: "/ghidra-ppc",
      },
      {
        text: "Kuna provider",
        source: "kuna-provider.md",
        route: "/kuna-provider",
      },
      {
        text: "Reverse-engineering tool integrations",
        source: "reverse-engineering-tools.md",
        route: "/reverse-engineering-tools",
      },
    ],
  },
  {
    text: "Contracts and evidence",
    items: [
      {
        text: "MCP runtime contracts",
        source: "reference/mcp-contracts.md",
        route: "/mcp-contracts",
      },
      {
        text: "Target failures",
        source: "reference/target-failures.md",
        route: "/target-failures",
      },
      {
        text: "Directory identity",
        source: "reference/directory-identity.md",
        route: "/directory-identity",
      },
      {
        text: "Reconstruction obligation ledgers",
        source: "reference/reconstruction-obligation-ledgers.md",
        route: "/reconstruction-obligation-ledgers",
      },
      {
        text: "Reconstruction coverage",
        source: "reconstruction-coverage.md",
        route: "/reconstruction-coverage",
      },
    ],
  },
  {
    text: "Development and verification",
    items: [
      {
        text: "Documentation ownership and authoring",
        source: "development/documentation.md",
        route: "/development/documentation",
      },
      {
        text: "Settings and recovery",
        source: "reference/limits-and-recovery.md",
        route: "/design/limits-and-recovery",
      },
      {
        text: "REA limit inventory",
        source: "reference/rea-limit-inventory.md",
        route: "/design/rea-limit-inventory",
      },
      {
        text: "MCP tool design",
        source: "development/tool-design.md",
        route: "/tool-design",
      },
      {
        text: "Testing REA",
        source: "development/testing.md",
        route: "/testing",
      },
      {
        text: "Client and agent verification",
        source: "development/client-verification.md",
        route: "/client-verification",
      },
      {
        text: "Reconstruction readiness conformance",
        source: "development/reconstruction-readiness.md",
        route: "/reconstruction-readiness",
      },
      {
        text: "Releasing REA",
        source: "development/releasing.md",
        route: "/releasing",
      },
      {
        text: "Testing lanes and provider verification",
        source: "testing-lanes.md",
        route: "/testing-lanes",
      },
      {
        text: "Measure MCP catalog costs in Codex",
        source: "mcp-catalog-evaluation.md",
        route: "/mcp-catalog-evaluation",
      },
      {
        text: "Static analysis in GitHub Actions",
        source: "ci-analysis.md",
        route: "/ci-analysis",
      },
    ],
  },
  {
    text: "Release migrations",
    items: [
      {
        text: "Upgrading from REA 6.1 to 6.2",
        source: "migrations/migration-6.2.md",
        route: "/migration-6.2",
      },
    ],
  },
  {
    text: "Signal recordings",
    items: [
      {
        text: "Recorded signal inspection",
        source: "guides/signals/signal-recordings.md",
        route: "/signal-recordings",
      },
    ],
  },
];

export const documentationRewrites = Object.fromEntries(
  documentationSections.flatMap((section) =>
    section.items.flatMap((item) => {
      const target = `${item.route.slice(1)}.md`;
      return item.source === target ? [] : [[item.source, target]];
    }),
  ),
);
