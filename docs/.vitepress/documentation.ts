// Authored guide ownership: physical sources and stable public routes.
const markdownPathForRoute = (route: string) => `${route.slice(1)}.md`;
const guideAtRoute = (text: string, route: string, sourcePrefix = "") => ({
  text,
  source: sourcePrefix + markdownPathForRoute(route),
  route,
});

export const documentationSections = [
  {
    text: "Getting started",
    items: [
      guideAtRoute(
        "Installation and setup",
        "/installation",
        "getting-started/",
      ),
      guideAtRoute(
        "Supported targets and requirements",
        "/supported-targets",
        "reference/",
      ),
      guideAtRoute(
        "Windows portable preparation",
        "/portable-windows",
        "getting-started/",
      ),
      guideAtRoute(
        "Client configuration and troubleshooting",
        "/client-configuration",
        "getting-started/",
      ),
      guideAtRoute("CLI and Evidence", "/cli", "getting-started/"),
      guideAtRoute(
        "Guided MCP prompts and completion",
        "/mcp-prompts",
        "getting-started/",
      ),
    ],
  },
  {
    text: "Desktop applications",
    items: [
      guideAtRoute("Desktop installation directories", "/desktop-applications"),
      guideAtRoute(
        "Desktop application capture",
        "/desktop-application-capture",
      ),
      guideAtRoute("Desktop application state", "/desktop-application-state"),
      guideAtRoute("Desktop application tasks", "/desktop-application-tasks"),
      guideAtRoute("Desktop application export", "/desktop-application-export"),
      guideAtRoute("Desktop build computer", "/desktop-build-computer"),
      guideAtRoute("Desktop build witness", "/desktop-build-witness"),
    ],
  },
  {
    text: "Agent environments",
    items: [
      guideAtRoute(
        "Build RL environments with REA",
        "/agent-environments-quickstart",
      ),
      guideAtRoute(
        "Agent environments from recorded captures",
        "/agent-environments",
      ),
    ],
  },
  {
    text: "Native binaries",
    items: [
      {
        text: "Differential verification with an external oracle",
        source:
          "guides/native/differential-verification-with-external-oracle.md",
        route: "/differential-verification-with-external-oracle",
      },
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
        text: "Native toolchain identification",
        source: "guides/native/native-toolchain.md",
        route: "/native-toolchain",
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
        text: "UniFFI libraries",
        source: "guides/native/uniffi-libraries.md",
        route: "/uniffi-libraries",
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
      guideAtRoute("Binary hardening", "/binary-hardening"),
      guideAtRoute("ELF note tables", "/elf-notes"),
      guideAtRoute("ELF dependency tables", "/elf-dependencies"),
      guideAtRoute("Linux kernel modules", "/kernel-modules"),
      guideAtRoute("PE Authenticode certificate tables", "/pe-certificates"),
      guideAtRoute("PE import and delay-load tables", "/pe-imports"),
      guideAtRoute(
        "PE TLS callbacks and load configuration",
        "/pe-load-config",
      ),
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
      guideAtRoute(
        "Match native functions across builds",
        "/native-function-matching",
      ),
      guideAtRoute("Rust binary dependency metadata", "/rust-binaries"),
      {
        text: "LabVIEW RSRC containers",
        source: "guides/native/labview-analysis.md",
        route: "/labview-analysis",
      },
      guideAtRoute("Static CUDA and HIP code objects", "/gpu-code-objects"),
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
      guideAtRoute("Electron fuse state", "/electron-fuses"),
      guideAtRoute(
        "Static JavaScript route inventory",
        "/javascript-route-inventory",
      ),
      guideAtRoute("Bun standalone executables", "/bun-standalone"),
      guideAtRoute("Deno compile executables", "/deno-standalone"),
      guideAtRoute("Node.js single executable applications", "/node-sea"),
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
      guideAtRoute("HTTP/3 capture lab", "/http3-capture-lab"),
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
      guideAtRoute("Offline Playwright traces", "/playwright-traces"),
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
      guideAtRoute(
        "Android boot and vendor_boot images",
        "/android-boot-image",
      ),
      guideAtRoute("Android DTBO partition images", "/android-dtbo"),
      guideAtRoute("APK signature schemes", "/apk-signature"),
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
      guideAtRoute("Apple IPS crash reports", "/apple-ips"),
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
      guideAtRoute(".NET single-file bundles", "/dotnet-bundles"),
      {
        text: ".NET resource sets",
        source: "guides/managed/dotnet-resources.md",
        route: "/dotnet-resources",
      },
      {
        text: "WPF BAML documents",
        source: "guides/managed/baml.md",
        route: "/baml",
      },
      {
        text: "Protobuf descriptors in .NET assemblies",
        source: "guides/managed/protobuf-descriptors.md",
        route: "/protobuf-descriptors",
      },
      {
        text: "Feature inventory of .NET assemblies",
        source: "guides/managed/feature-inventory.md",
        route: "/managed-feature-inventory",
      },
      guideAtRoute("IL2CPP metadata", "/il2cpp-metadata"),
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
        text: "Firmware CPU and load-base candidates",
        source: "guides/firmware/firmware-architecture-candidates.md",
        route: "/firmware-architecture-candidates",
      },
      {
        text: "Firmware MMIO access disassembly",
        source: "guides/firmware/firmware-mmio.md",
        route: "/firmware-mmio",
      },
      {
        text: "Non-MMIO hardware instruction channels",
        source: "guides/firmware/hardware-instruction-channels.md",
        route: "/hardware-instruction-channels",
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
      guideAtRoute("Flattened devicetree inspection", "/devicetree"),
      guideAtRoute("ESP flash images", "/esp-flash-image"),
      {
        text: "ESP-IDF NVS partitions",
        source: "guides/firmware/esp-nvs.md",
        route: "/esp-nvs",
      },
      guideAtRoute("ESP images", "/esp-image"),
      guideAtRoute("U-Boot FIT images", "/fit-images"),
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
        text: "MCUboot images",
        source: "guides/firmware/mcuboot-images.md",
        route: "/mcuboot-images",
      },
      guideAtRoute("Intel HEX and S-record images", "/hex-records"),
      guideAtRoute("UF2 and DfuSe images", "/uf2-dfuse"),
      guideAtRoute("U-Boot legacy uImage containers", "/uimage"),
      guideAtRoute("uClinux bFLT flat executables", "/bflt-executables"),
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
      guideAtRoute("Offline API contract inventory", "/api-contracts"),
      guideAtRoute(
        "CycloneDX dependencies",
        "/cyclonedx-view",
        "guides/native/",
      ),
      guideAtRoute(
        "Maven POM and Gradle module metadata",
        "/maven-gradle-metadata",
      ),
      guideAtRoute("Release exposure", "/release-exposure"),
      guideAtRoute("Model file declarations", "/model-artifacts"),
      guideAtRoute(
        "Python packaged applications",
        "/python-packaged-applications",
      ),
      guideAtRoute("Debian package inspection", "/deb-package"),
      guideAtRoute("CPython pyc inspection", "/python-pyc"),
      guideAtRoute(
        "Lua precompiled chunks",
        "/lua-bytecode",
        "guides/artifacts/",
      ),
      guideAtRoute("Erlang BEAM files", "/erlang-beam"),
      guideAtRoute("Godot PCK archives", "/godot-pck"),
      guideAtRoute("UnityFS AssetBundle archives", "/unityfs"),
      guideAtRoute("iNES containers", "/ines-containers"),
      guideAtRoute("Game Boy ROMs", "/game-boy-roms", "guides/firmware/"),
      guideAtRoute("Game Boy Advance ROMs", "/gba-roms", "guides/firmware/"),
      guideAtRoute("Nintendo DS ROMs", "/nds-roms", "guides/firmware/"),
      guideAtRoute(
        "Sega Mega Drive ROMs",
        "/mega-drive-roms",
        "guides/firmware/",
      ),
      guideAtRoute("Nintendo 64 ROMs", "/n64-roms", "guides/firmware/"),
      guideAtRoute("PlayStation executables", "/psx-exe", "guides/firmware/"),
      guideAtRoute("Flash SWF files", "/swf-artifacts", "guides/artifacts/"),
      guideAtRoute("Unix ar archives", "/ar-archives", "guides/artifacts/"),
      guideAtRoute(
        "MetaTrader compiled programs (EX4 and EX5)",
        "/mql-programs",
        "guides/artifacts/",
      ),
      guideAtRoute("WeChat mini-program wxapkg archives", "/wxapkg"),
      guideAtRoute("macOS flat installer packages", "/macos-pkg"),
      guideAtRoute(
        "ISO 9660 disc images",
        "/iso9660-images",
        "guides/firmware/",
      ),
      guideAtRoute("tar and gzip-compressed tar archives", "/tar-archives"),
      guideAtRoute(
        "Nintendo Switch NSO and NRO executables",
        "/switch-executables",
        "guides/firmware/",
      ),
      guideAtRoute(
        "GPU asset headers: DDS, GLB, KTX and KTX2",
        "/gpu-asset-headers",
      ),
      guideAtRoute(
        "Media and cache asset headers: Ogg Opus, RIFF/XMA2, Bink 2 and Vulkan pipeline caches",
        "/media-asset-headers",
      ),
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
        text: "32-bit ARM (armhf) analysis through Ghidra",
        source: "providers/ghidra-arm.md",
        route: "/ghidra-arm",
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
      guideAtRoute("GameCube DOL analysis through Ghidra", "/ghidra-dol"),
      guideAtRoute("PowerPC ELF analysis through Ghidra", "/ghidra-ppc"),
      guideAtRoute("Kuna provider", "/kuna-provider"),
      guideAtRoute(
        "Reverse-engineering tool integrations",
        "/reverse-engineering-tools",
      ),
    ],
  },
  {
    text: "Contracts and evidence",
    items: [
      guideAtRoute("MCP runtime contracts", "/mcp-contracts", "reference/"),
      guideAtRoute("Target failures", "/target-failures", "reference/"),
      guideAtRoute("Directory identity", "/directory-identity", "reference/"),
      guideAtRoute(
        "Reconstruction obligation ledgers",
        "/reconstruction-obligation-ledgers",
        "reference/",
      ),
      guideAtRoute("Reconstruction coverage", "/reconstruction-coverage"),
    ],
  },
  {
    text: "Development and verification",
    items: [
      guideAtRoute(
        "Documentation ownership and authoring",
        "/development/documentation",
      ),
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
        text: "Adding an artifact format",
        source: "development/artifact-formats.md",
        route: "/artifact-formats",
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
      guideAtRoute("Testing lanes and provider verification", "/testing-lanes"),
      guideAtRoute(
        "Measure MCP catalog costs in Codex",
        "/mcp-catalog-evaluation",
      ),
      guideAtRoute("Static analysis in GitHub Actions", "/ci-analysis"),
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
      const target = markdownPathForRoute(item.route);
      return item.source === target ? [] : [[item.source, target]];
    }),
  ),
);
