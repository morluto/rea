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
      guideAtRoute(
        "Differential verification with an external oracle",
        "/differential-verification-with-external-oracle",
        "guides/native/",
      ),
      guideAtRoute(
        "Native binary investigation",
        "/native-investigation",
        "guides/native/",
      ),
      guideAtRoute(
        "Go binary build metadata",
        "/go-binaries",
        "guides/native/",
      ),
      guideAtRoute("DWARF compile units", "/dwarf-units", "guides/native/"),
      guideAtRoute(
        "Native toolchain identification",
        "/native-toolchain",
        "guides/native/",
      ),
      guideAtRoute(
        "Offline binary diagnostics",
        "/binary-diagnostics",
        "guides/native/",
      ),
      guideAtRoute("YARA rule matches", "/yara-matches", "guides/native/"),
      guideAtRoute(
        "ELF separate debug files",
        "/elf-debug-link",
        "guides/native/",
      ),
      guideAtRoute(
        "ELF and Mach-O initializer functions",
        "/native-initializers",
        "guides/native/",
      ),
      guideAtRoute(
        "ELF unwind function ranges",
        "/elf-unwind-ranges",
        "guides/native/",
      ),
      guideAtRoute(
        "Mach-O function starts",
        "/macho-function-starts",
        "guides/native/",
      ),
      guideAtRoute(
        "Linux kernel build config",
        "/kernel-build-config",
        "guides/native/",
      ),
      guideAtRoute("UniFFI libraries", "/uniffi-libraries", "guides/native/"),
      guideAtRoute(
        "Recorded crash evidence",
        "/recorded-crashes",
        "guides/native/",
      ),
      guideAtRoute(
        "Windows Shell Link shortcuts",
        "/windows-shortcut",
        "guides/native/",
      ),
      guideAtRoute(
        "Acquired NTFS metadata",
        "/ntfs-metadata",
        "guides/native/",
      ),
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
      guideAtRoute(
        "PE x64 exception-directory function ranges",
        "/pe-unwind-ranges",
        "guides/native/",
      ),
      guideAtRoute("PE overlay", "/pe-overlay", "guides/native/"),
      guideAtRoute(
        "Match native functions across builds",
        "/native-function-matching",
      ),
      guideAtRoute("Rust binary dependency metadata", "/rust-binaries"),
      guideAtRoute(
        "LabVIEW RSRC containers",
        "/labview-analysis",
        "guides/native/",
      ),
      guideAtRoute("Static CUDA and HIP code objects", "/gpu-code-objects"),
    ],
  },
  {
    text: "JavaScript and Electron",
    items: [
      guideAtRoute(
        "JavaScript Application Graph",
        "/javascript-application-graph",
        "guides/javascript/",
      ),
      guideAtRoute(
        "Cross-layer JavaScript application workflows",
        "/javascript-application-workflows",
        "guides/javascript/",
      ),
      guideAtRoute(
        "JavaScript artifact reconstruction",
        "/javascript-artifact-reconstruction",
        "guides/javascript/",
      ),
      guideAtRoute(
        "JavaScript source recovery",
        "/javascript-recovery",
        "guides/javascript/",
      ),
      guideAtRoute(
        "Passive Node and Electron runtime observation",
        "/javascript-runtime-observation",
        "guides/javascript/",
      ),
      guideAtRoute(
        "JavaScript static/runtime reconciliation",
        "/javascript-runtime-reconciliation",
        "guides/javascript/",
      ),
      guideAtRoute(
        "Electron file-page observation",
        "/electron-observation",
        "guides/javascript/",
      ),
      guideAtRoute(
        "V8 code cache inspection",
        "/v8-code-cache",
        "guides/javascript/",
      ),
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
      guideAtRoute(
        "Website observation with CDP",
        "/browser-observation",
        "guides/web/",
      ),
      guideAtRoute(
        "Browser scenario contract",
        "/browser-scenario-contract",
        "guides/web/",
      ),
      guideAtRoute(
        "Website runtime source attribution",
        "/web-runtime",
        "guides/web/",
      ),
      guideAtRoute(
        "Historical web network captures",
        "/web-network-captures",
        "guides/web/",
      ),
      guideAtRoute("HTTP/3 capture lab", "/http3-capture-lab"),
      guideAtRoute(
        "Captured website source locations",
        "/web-source-location",
        "guides/web/",
      ),
      guideAtRoute(
        "Captured website module relationships",
        "/website-module-trace",
        "guides/web/",
      ),
      guideAtRoute(
        "Captured website scripts and static JavaScript analysis",
        "/website-script-export",
        "guides/web/",
      ),
      guideAtRoute("Offline Playwright traces", "/playwright-traces"),
    ],
  },
  {
    text: "Android applications",
    items: [
      guideAtRoute(
        "Static Android APK analysis",
        "/android-analysis",
        "guides/android/",
      ),
      guideAtRoute(
        "Apktool resource decoding",
        "/apktool-resource-analysis",
        "guides/android/",
      ),
      guideAtRoute(
        "ADB device inspection and acquisition",
        "/adb-device-analysis",
        "guides/android/",
      ),
      guideAtRoute(
        "Flutter build identification",
        "/flutter-analysis",
        "guides/android/",
      ),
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
      guideAtRoute(
        "Apple Application Inventory Projection",
        "/apple-application-analysis",
        "guides/apple/",
      ),
      guideAtRoute("Apple IPS crash reports", "/apple-ips"),
    ],
  },
  {
    text: ".NET assemblies",
    items: [
      guideAtRoute(
        "Managed-code analysis",
        "/managed-code-analysis",
        "guides/managed/",
      ),
      guideAtRoute("NuGet packages", "/nuget-nupkg", "guides/managed/"),
      guideAtRoute(
        "VS Code extension packages",
        "/vsix-package",
        "guides/managed/",
      ),
      guideAtRoute(".NET single-file bundles", "/dotnet-bundles"),
      guideAtRoute(
        ".NET resource sets",
        "/dotnet-resources",
        "guides/managed/",
      ),
      guideAtRoute("WPF BAML documents", "/baml", "guides/managed/"),
      guideAtRoute(
        "Protobuf descriptors in .NET assemblies",
        "/protobuf-descriptors",
        "guides/managed/",
      ),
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
      guideAtRoute(
        "Firmware analysis",
        "/firmware-analysis",
        "guides/firmware/",
      ),
      guideAtRoute(
        "Firmware interrupt and trap vector tables",
        "/firmware-vector-tables",
        "guides/firmware/",
      ),
      guideAtRoute(
        "Firmware CPU and load-base candidates",
        "/firmware-architecture-candidates",
        "guides/firmware/",
      ),
      guideAtRoute(
        "Firmware MMIO access disassembly",
        "/firmware-mmio",
        "guides/firmware/",
      ),
      guideAtRoute(
        "Non-MMIO hardware instruction channels",
        "/hardware-instruction-channels",
        "guides/firmware/",
      ),
      guideAtRoute(
        "Android OTA update payloads",
        "/android-ota-payload",
        "guides/firmware/",
      ),
      guideAtRoute(
        "Android Verified Boot vbmeta images",
        "/android-vbmeta",
        "guides/firmware/",
      ),
      guideAtRoute(
        "Android sparse images",
        "/android-sparse-image",
        "guides/firmware/",
      ),
      guideAtRoute("UBI images", "/ubi-images", "guides/firmware/"),
      guideAtRoute("Flattened devicetree inspection", "/devicetree"),
      guideAtRoute("ESP flash images", "/esp-flash-image"),
      guideAtRoute("ESP-IDF NVS partitions", "/esp-nvs", "guides/firmware/"),
      guideAtRoute("ESP images", "/esp-image"),
      guideAtRoute("U-Boot FIT images", "/fit-images"),
      guideAtRoute(
        "Qualcomm MBN images",
        "/qualcomm-mbn-images",
        "guides/firmware/",
      ),
      guideAtRoute("Image4 containers", "/image4-containers", "guides/apple/"),
      guideAtRoute("MCUboot images", "/mcuboot-images", "guides/firmware/"),
      guideAtRoute("Intel HEX and S-record images", "/hex-records"),
      guideAtRoute("UF2 and DfuSe images", "/uf2-dfuse"),
      guideAtRoute("U-Boot legacy uImage containers", "/uimage"),
      guideAtRoute("uClinux bFLT flat executables", "/bflt-executables"),
    ],
  },
  {
    text: "Container images",
    items: [
      guideAtRoute(
        "OCI image layouts",
        "/oci-image-layout",
        "guides/artifacts/",
      ),
    ],
  },
  {
    text: "Audit logs",
    items: [
      guideAtRoute(
        "Kubernetes audit logs",
        "/kubernetes-audit-logs",
        "guides/artifacts/",
      ),
    ],
  },
  {
    text: "HarmonyOS packages",
    items: [
      guideAtRoute(
        "Static HarmonyOS package inventory",
        "/harmony-analysis",
        "guides/harmony/",
      ),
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
        text: "WeChat mini-program wxapkg archives",
        source: "wxapkg.md",
        route: "/wxapkg",
      },
      {
        text: "Android binary XML (AXML)",
        source: "guides/android/axml.md",
        route: "/axml",
      },
      {
        text: "Android compiled resources (arsc)",
        source: "guides/android/arsc.md",
        route: "/arsc",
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
      guideAtRoute(
        "Offline WebAssembly artifacts",
        "/wasm-artifacts",
        "guides/wasm/",
      ),
    ],
  },
  {
    text: "EVM contracts",
    items: [
      guideAtRoute("Offline EVM bytecode", "/evm-bytecode", "guides/evm/"),
    ],
  },
  {
    text: "Databases and recorded packets",
    items: [
      guideAtRoute(
        "SQLite database snapshots",
        "/sqlite-databases",
        "guides/data/",
      ),
      guideAtRoute(
        "Recorded packet capture inspection",
        "/packet-captures",
        "guides/data/",
      ),
      guideAtRoute(
        "Packet capture summaries",
        "/pcap-analysis",
        "guides/data/",
      ),
      guideAtRoute(
        "Offline Windows event logs",
        "/evtx-archives",
        "guides/data/",
      ),
    ],
  },
  {
    text: "Process capture and instrumentation",
    items: [
      guideAtRoute("Process capture", "/process-capture", "guides/runtime/"),
      guideAtRoute(
        "Frida instrumentation",
        "/frida-instrumentation",
        "guides/runtime/",
      ),
    ],
  },
  {
    text: "Provider setup and formats",
    items: [
      guideAtRoute(
        "Ghidra provider semantics",
        "/ghidra-provider",
        "providers/",
      ),
      guideAtRoute(
        "DOS MZ and COM analysis with Ghidra",
        "/ghidra-dos",
        "providers/",
      ),
      guideAtRoute(
        "Optional NativeAOT metadata recovery",
        "/ghidra-nativeaot",
        "providers/",
      ),
      guideAtRoute(
        "MIPS ELF analysis through Ghidra",
        "/ghidra-mips",
        "providers/",
      ),
      guideAtRoute(
        "PSP static ELF analysis through Ghidra",
        "/ghidra-psp",
        "providers/",
      ),
      guideAtRoute(
        "RISC-V ELF analysis through Ghidra",
        "/ghidra-riscv",
        "providers/",
      ),
      guideAtRoute(
        "32-bit ARM (armhf) analysis through Ghidra",
        "/ghidra-arm",
        "providers/",
      ),
      guideAtRoute("Windows Ghidra P0", "/windows-ghidra-p0", "providers/"),
      guideAtRoute(
        "Headerless raw-binary analysis with Ghidra",
        "/raw-binary",
        "providers/",
      ),
      guideAtRoute("IDA provider", "/ida-provider", "providers/"),
      guideAtRoute(
        "JEB instrumentation and analysis",
        "/jeb-analysis",
        "providers/",
      ),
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
      guideAtRoute("MCP tool design", "/tool-design", "development/"),
      guideAtRoute(
        "Adding an artifact format",
        "/artifact-formats",
        "development/",
      ),
      guideAtRoute("Testing REA", "/testing", "development/"),
      guideAtRoute(
        "Client and agent verification",
        "/client-verification",
        "development/",
      ),
      guideAtRoute(
        "Reconstruction readiness conformance",
        "/reconstruction-readiness",
        "development/",
      ),
      guideAtRoute("Releasing REA", "/releasing", "development/"),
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
      guideAtRoute(
        "Upgrading from REA 6.1 to 6.2",
        "/migration-6.2",
        "migrations/",
      ),
    ],
  },
  {
    text: "Signal recordings",
    items: [
      guideAtRoute(
        "Recorded signal inspection",
        "/signal-recordings",
        "guides/signals/",
      ),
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
