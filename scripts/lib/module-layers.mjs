export const LAYER_ORDER = Object.freeze([
  "kernel",
  "domain",
  "contracts",
  "foundation",
  "ports",
  "providerCore",
  "providers",
  "application",
  "composition",
  "adapters",
]);

const units = (layer, names) => names.map((name) => [name, layer]);

export const UNIT_LAYERS = Object.freeze(
  Object.fromEntries([
    ...units("kernel", ["kernel"]),
    ...units("domain", ["domain"]),
    ...units("contracts", ["contracts"]),
    ...units("foundation", [
      "compression",
      "config",
      "filesystem",
      "hopperPaths",
      "platform",
      "process",
      "resources",
      "windows",
      "generatedPackageMetadata.ts",
      "identity.ts",
      "logger.ts",
    ]),
    ...units("ports", ["ports"]),
    ...units("providerCore", ["providers"]),
    ...units("providers", [
      "adb",
      "android",
      "apkSignature",
      "apktool",
      "artifacts",
      "binaryNinja",
      "browser",
      "captures",
      "cutter",
      "deb",
      "desktop",
      "dotnet",
      "electron",
      "erlang",
      "evm",
      "firmware",
      "flutter",
      "frida",
      "gdb",
      "ghidra",
      "go",
      "gpu",
      "hopper",
      "ida",
      "il2cpp",
      "labview",
      "inspector",
      "javascript",
      "java",
      "jeb",
      "jvm",
      "kuna",
      "model",
      "native",
      "nuget",
      "vsix",
      "objdump",
      "oci",
      "pcap",
      "python",
      "radare2",
      "reference",
      "rizin",
      "rust",
      "signals",
      "sqlite",
      "uefi",
      "v8",
      "wasm",
      "yara",
    ]),
    ...units("application", ["application"]),
    ...units("composition", ["composition"]),
    ...units("adapters", [
      "cli",
      "main",
      "server",
      "cli.ts",
      "cliBuiltinArguments.ts",
      "cliConfiguration.ts",
      "cliLoader.ts",
      "cliLogging.ts",
      "cliOneShot.ts",
      "doctorRuntime.ts",
      "main.ts",
      "mcpDoctor.ts",
      "recordedCliCommandRegistrations.ts",
      "recordedMcpCatalog.ts",
    ]),
  ]),
);

export const LAYER_EXCEPTIONS = Object.freeze([]);

const sourcePath = (path) => path.replace(/\.js$/u, ".ts");
export const isLayerException = (file, target) =>
  LAYER_EXCEPTIONS.some(
    (exception) =>
      exception.file === sourcePath(file) &&
      exception.target === sourcePath(target),
  );

const PRODUCTION_SOURCE = /^src\/.+\.(?:ts|js)$/u;
const NON_PRODUCTION = /\.(?:test|spec|fixture)\.(?:ts|js)$|\.d\.ts$/u;

export const sourceUnit = (path) => {
  if (!PRODUCTION_SOURCE.test(path) || NON_PRODUCTION.test(path))
    return undefined;
  return path.split("/")[1].replace(/\.js$/u, ".ts");
};

const rank = (unit) => LAYER_ORDER.indexOf(UNIT_LAYERS[unit]);

const mutualPairs = (edges) =>
  [...edges.keys()]
    .map((key) => key.split(" -> "))
    .filter(([from, to]) => from < to && edges.has(`${to} -> ${from}`))
    .map(([from, to]) => `${from} <-> ${to}`)
    .sort();

export const layerGraphFacts = (imports, files = []) => {
  const edges = new Map();
  const cross = new Map();
  const entry = new Map();
  const undeclared = new Set();
  const countProviderBoundary = (from, to, target, key) => {
    if (isProviderUnit(from) && isProviderUnit(to)) {
      if (!isDeclaredProviderDependency(from, to, target))
        cross.set(key, (cross.get(key) ?? 0) + 1);
    } else if (requiresEntry(from, to) && !isEntryFile(to, target))
      entry.set(key, (entry.get(key) ?? 0) + 1);
  };
  for (const file of files) {
    const unit = sourceUnit(file);
    if (unit !== undefined && UNIT_LAYERS[unit] === undefined)
      undeclared.add(unit);
  }
  for (const { file, target } of imports) {
    const from = sourceUnit(file);
    const to = sourceUnit(target);
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from} -> ${to}`;
    countProviderBoundary(from, to, target, key);
    if (isLayerException(file, target)) continue;
    for (const unit of [from, to])
      if (UNIT_LAYERS[unit] === undefined) undeclared.add(unit);
    edges.set(key, (edges.get(key) ?? 0) + 1);
  }
  const upward = {};
  for (const [key, count] of [...edges].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const [from, to] = key.split(" -> ");
    if (undeclared.has(from) || undeclared.has(to)) continue;
    if (rank(from) < rank(to)) upward[key] = count;
  }
  return {
    undeclared: [...undeclared].sort(),
    upward,
    cycles: mutualPairs(edges),
    crossProvider: sortedCounts(cross),
    entry: sortedCounts(entry),
  };
};

export const isProviderUnit = (unit) => UNIT_LAYERS[unit] === "providers";

const ENTRY_IMPORTER_LAYERS = new Set([
  "application",
  "composition",
  "adapters",
]);

export const ENTRY_FILES = Object.freeze(
  Object.fromEntries(
    Object.entries({
      resources: ["index.ts"],
      adb: ["AdbProvider.ts", "AdbProviderIdentity.ts"],
      android: [
        "JadxDoctor.ts",
        "JadxMcpTransport.ts",
        "JadxProvider.ts",
        "JadxRelease.ts",
      ],
      apkSignature: ["ApkSignatureProvider.ts", "ApkSignatureRelease.ts"],
      apktool: ["ApktoolProvider.ts", "ApktoolProviderIdentity.ts"],
      artifacts: [
        "ArtifactMemberSelection.ts",
        "ArtifactProvider.ts",
        "ArtifactProviderMetadata.ts",
        "DesktopApplicationReader.ts",
        "formatRecordHeaderPage.ts",
        "JvmDebugArtifactReader.ts",
        "ReleaseExposureReader.ts",
        "inventory/ArtifactInventory.ts",
        "inventory/scanCanonical.ts",
        "javascript/JavaScriptArtifactFiles.ts",
        "javascript/JavaScriptArtifactReader.ts",
      ],
      browser: [
        "CdpBrowserProvider.ts",
        "CdpElectronProvider.ts",
        "IsolatedWebBundleAnalyzer.ts",
        "PlaywrightBrowserScenarioProvider.ts",
        "PlaywrightElectronActiveProvider.ts",
        "PlaywrightScenarioSession.ts",
        "WebBundleAnalysisWorkerServer.ts",
        "assets/WebSourceLocationArtifacts.ts",
        "execution/CdpWebRuntimeProvider.ts",
        "history/CaptureProviderIdentities.ts",
        "history/HistoricalCaptureDecoder.ts",
        "history/MitmproxyCaptureAdapter.ts",
        "history/NodeCaptureAdapter.ts",
        "history/playwrightTrace/PlaywrightTraceDecoder.ts",
        "modules/NativeModuleResolver.ts",
        "modules/WebModuleArtifacts.ts",
        "providerIdentities.ts",
      ],
      captures: ["TsharkCaptureProvider.ts", "TsharkProviderIdentity.ts"],
      cutter: [
        "CutterBridgeClient.ts",
        "CutterBridgeService.ts",
        "CutterProviderIdentity.ts",
      ],
      deb: ["DebPackageProvider.ts", "DebPackageProviderIdentity.ts"],
      desktop: [
        "AgentEnvComputer.ts",
        "AgentEnvProviderIdentity.ts",
        "BuildComputerEnvironment.ts",
        "DconfDatabaseReader.ts",
        "DesktopBuildDoctorFacts.ts",
        "DesktopBuildSetupHost.ts",
        "DesktopCaptureProvider.ts",
        "DesktopSessionRequests.ts",
        "AgentEnvComputerHelper.ts",
        "AgentEnvSolveHelper.ts",
        "BuildComputerController.ts",
        "BuildComputerLongRuns.ts",
        "BuildSecretFiles.ts",
        "ScreenJudgeProcess.ts",
        "HostFileRead.ts",
      ],
      dotnet: [
        "ManagedStaticProvider.ts",
        "ManagedStaticProviderMetadata.ts",
        "baml/BamlProvider.ts",
        "baml/BamlProviderIdentity.ts",
        "protobuf/ProtobufDescriptorsProvider.ts",
        "protobuf/ProtobufDescriptorsProviderIdentity.ts",
        "features/ManagedFeatureInventoryProvider.ts",
        "features/ManagedFeatureInventoryProviderIdentity.ts",
      ],
      electron: ["ElectronFuseProvider.ts", "ElectronFuseProviderIdentity.ts"],
      erlang: ["BeamProvider.ts", "ErlangBeamProviderIdentity.ts"],
      evm: [
        "SolidityAbiPayloadProvider.ts",
        "SolidityMetadataBindingProvider.ts",
        "SoliditySourceMapProvider.ts",
        "EvmoleInterfaceProvider.ts",
        "EvmoleProviderIdentity.ts",
      ],
      uefi: [
        "UefiAnalysisProvider.ts",
        "UefiProviderIdentity.ts",
        "UefiFormatProbe.ts",
      ],
      firmware: [
        "FirmwareCommand.ts",
        "FirmwareProvider.ts",
        "FirmwareProviderIdentities.ts",
        "architectureCandidates/FirmwareArchitectureCandidatesProvider.ts",
        "devicetree/DevicetreeProvider.ts",
        "espNvs/EspNvsProvider.ts",
        "mmio/FirmwareMmioProvider.ts",
        "vectorTable/FirmwareVectorTableProvider.ts",
      ],
      flutter: ["FlutterBuildProvider.ts", "FlutterProviderIdentity.ts"],
      frida: [
        "FridaBindingReadiness.ts",
        "FridaInstrumentationManager.ts",
        "FridaProviderIdentity.ts",
      ],
      gdb: [
        "GdbCommandClassification.ts",
        "GdbProviderIdentity.ts",
        "GdbSessionManager.ts",
      ],
      ghidra: [
        "GhidraDoctor.ts",
        "GhidraProvider.ts",
        "GhidraProviderMetadata.ts",
      ],
      go: ["GoBinaryProvider.ts", "GoBinaryProviderIdentity.ts"],
      gpu: ["GpuCodeObjectsProvider.ts", "GpuCodeObjectsProviderIdentity.ts"],
      hopper: [
        "HopperProvider.ts",
        "HopperProviderMetadata.ts",
        "LinuxPrivateDisplayProbe.ts",
        "MacHopperPython.ts",
      ],
      binaryNinja: [
        "BinaryNinjaConfiguration.ts",
        "BinaryNinjaDoctor.ts",
        "BinaryNinjaProvider.ts",
        "BinaryNinjaProviderCapabilities.ts",
      ],
      ida: [
        "IdaConfiguration.ts",
        "IdaDoctor.ts",
        "IdaMcpConnection.ts",
        "IdaProvider.ts",
        "IdaProviderMetadata.ts",
      ],
      il2cpp: [
        "Il2CppMetadataProviderIdentity.ts",
        "Il2cppGhidraSeedWriter.ts",
        "Il2cppMetadataProvider.ts",
      ],
      labview: ["LabviewArtifactProvider.ts", "LabviewProviderIdentity.ts"],
      inspector: ["V8InspectorProvider.ts", "providerIdentity.ts"],
      java: [
        "MavenGradleMetadataProvider.ts",
        "MavenGradleMetadataProviderIdentity.ts",
      ],
      javascript: [
        "analysis/JavaScriptAnalysisTransfer.ts",
        "analysis/JavaScriptAnalysisWorkerServer.ts",
        "analysis/JavaScriptSourceAnalysis.ts",
        "recovery/WakaruCommand.ts",
        "recovery/WakaruProvider.ts",
        "recovery/WakaruProviderIdentity.ts",
        "sourceMaps/SourceMapDecoder.ts",
      ],
      jvm: ["VineflowerProvider.ts", "VineflowerProviderIdentity.ts"],
      jeb: ["JebMcpConnection.ts", "JebProvider.ts", "JebProviderIdentity.ts"],
      kuna: ["KunaDoctor.ts", "KunaProvider.ts", "KunaProviderMetadata.ts"],
      model: ["ModelArtifactProvider.ts", "ModelArtifactProviderIdentity.ts"],
      native: [
        "NativeMacOSProvider.ts",
        "NativeMacOSProviderMetadata.ts",
        "NativeMacosProviderIdentity.ts",
        "NativeUiProvider.ts",
        "NativeUiProviderIdentity.ts",
        "NativeUiProviderMetadata.ts",
        "NativeWindowsProvider.ts",
        "NativeWindowsProviderIdentity.ts",
        "NativeWindowsProviderMetadata.ts",
        "apple/AppleDeclarationReader.ts",
        "apple/AppleIpsProvider.ts",
        "apple/MachoFunctionStartsProvider.ts",
        "apple/PrivacyManifestProvider.ts",
        "apple/ProvisioningProfileProvider.ts",
        "cpp/CppClassesProvider.ts",
        "debugMap/DelphiMapProvider.ts",
        "dwarf/DwarfUnitsProvider.ts",
        "elf/ElfDebugLinkProvider.ts",
        "elf/ElfDependenciesProvider.ts",
        "elf/ElfNotesProvider.ts",
        "elf/ElfUnwindRangesProvider.ts",
        "elf/KernelBuildConfigProvider.ts",
        "elf/KernelModuleProvider.ts",
        "exports/NativeExportsProvider.ts",
        "hardening/BinaryHardeningProvider.ts",
        "initializers/NativeInitializersProvider.ts",
        "minidump/WindowsMinidumpProvider.ts",
        "pe/PeCertificatesProvider.ts",
        "pe/PeImportsProvider.ts",
        "pe/PeLoadConfigProvider.ts",
        "pe/PeUnwindRangesProvider.ts",
        "pe/PeOverlayProvider.ts",
        "pe/PeResourcesProvider.ts",
        "pwntools/PwntoolsDecoder.ts",
        "pwntools/PwntoolsLayoutProvider.ts",
        "pwntools/PwntoolsProviderIdentity.ts",
        "pwntools/PwntoolsRecordedCrashProvider.ts",
        "toolchain/NativeToolchainProvider.ts",
        "uniffi/UniffiLibraryProvider.ts",
        "windows/WindowsShortcutProvider.ts",
      ],
      nuget: ["NugetNupkgProvider.ts", "NugetNupkgProviderIdentity.ts"],
      vsix: ["VsixPackageProvider.ts", "VsixPackageProviderIdentity.ts"],
      objdump: ["ObjdumpCommand.ts", "ObjdumpProviderIdentity.ts"],
      oci: ["OciImageLayoutProvider.ts", "OciImageLayoutProviderIdentity.ts"],
      pcap: [
        "PcapConfiguration.ts",
        "PcapProvider.ts",
        "PcapProviderIdentity.ts",
      ],
      python: [
        "PythonPycProvider.ts",
        "PythonPycProviderIdentity.ts",
        "PythonWheelProvider.ts",
        "PythonWheelProviderIdentity.ts",
      ],
      radare2: [
        "Radare2Command.ts",
        "Radare2Doctor.ts",
        "Radare2SessionManager.ts",
        "Radiff2Command.ts",
        "Rabin2Command.ts",
        "Rabin2Doctor.ts",
        "Rasm2Command.ts",
        "Rasm2Doctor.ts",
        "Rafind2Command.ts",
        "Rafind2Doctor.ts",
        "Rahash2Command.ts",
        "Rahash2Doctor.ts",
        "Rasign2Command.ts",
        "Rasign2Doctor.ts",
        "Radare2AnalysisProvider.ts",
        "Radare2AnalysisCapabilities.ts",
        "SuiteCommand.ts",
        "SuiteDoctor.ts",
      ],
      reference: [
        "ReferenceSourceFailureBuilders.ts",
        "ReferenceSourceReader.ts",
        "ReferenceSourceReaderTypes.ts",
      ],
      rizin: [
        "RizinCommand.ts",
        "RizinDebugSessionManager.ts",
        "RizinDebuggerProviderIdentity.ts",
        "RizinProviderIdentity.ts",
      ],
      rust: ["RustBinaryProvider.ts", "RustBinaryProviderIdentity.ts"],
      signals: ["SigrokProviderIdentity.ts", "SigrokRecordingProvider.ts"],
      sqlite: ["SqliteDatabaseProvider.ts"],
      v8: ["V8CodeCacheProvider.ts", "V8CodeCacheProviderIdentity.ts"],
      wasm: ["WabtArtifactProvider.ts", "WabtRelease.ts"],
      yara: ["YaraMatchesProvider.ts", "YaraProviderIdentity.ts"],
    }).map(([unit, files]) => [unit, Object.freeze(files)]),
  ),
);

const requiresEntry = (from, to) =>
  isProviderUnit(to)
    ? ENTRY_IMPORTER_LAYERS.has(UNIT_LAYERS[from])
    : ENTRY_FILES[to] !== undefined;

const isEntryFile = (unit, target) =>
  (ENTRY_FILES[unit] ?? []).some(
    (file) => sourcePath(target) === `src/${unit}/${file}`,
  );

export const PROVIDER_DEPENDENCIES = Object.freeze([
  Object.freeze({
    from: "artifacts",
    to: "native",
    files: Object.freeze(["pe/PeUnsignedDigest.ts"]),
    reason:
      "ASAR inventory explains PE Authenticode signed-after-packing integrity mismatches",
  }),
  Object.freeze({
    from: "artifacts",
    to: "uefi",
    files: Object.freeze(["UefiArtifactReader.ts", "UefiFormatProbe.ts"]),
    reason:
      "artifact inventory uses the UEFI provider's format admission and FV/FFS reader",
  }),
  Object.freeze({
    from: "inspector",
    to: "browser",
    files: Object.freeze([
      "CdpCaptureValues.ts",
      "CdpConnection.ts",
      "CdpDiscoveryTargets.ts",
      "CdpEndpoint.ts",
      "CdpScriptContextFacts.ts",
      "CdpTargetSessionOwner.ts",
      "ElectronFileScope.ts",
      "protocol/CdpEvents.ts",
    ]),
    reason:
      "the V8 inspector reuses the browser provider's CDP client and Electron file scope",
  }),
  Object.freeze({
    from: "browser",
    to: "electron",
    files: Object.freeze([
      "ElectronFuseFailures.ts",
      "ElectronFusePath.ts",
      "ElectronFuseReader.ts",
    ]),
    reason:
      "active Electron capture checks the inspect-arguments fuse with the electron provider's fuse reader",
  }),
  Object.freeze({
    from: "desktop",
    to: "electron",
    files: Object.freeze(["ElectronFuseReader.ts"]),
    reason:
      "the Linux application inventory detects Electron executables with the electron provider's fuse reader",
  }),
  Object.freeze({
    from: "captures",
    to: "pcap",
    files: Object.freeze(["PcapConfiguration.ts"]),
    reason:
      "live packet capture selects and verifies tshark with the pcap provider's Wireshark tool configuration",
  }),
]);

const isDeclaredProviderDependency = (from, to, target) =>
  PROVIDER_DEPENDENCIES.some(
    (dependency) =>
      dependency.from === from &&
      dependency.to === to &&
      dependency.files.some(
        (file) => sourcePath(target) === `src/${to}/${file}`,
      ),
  );

const sortedCounts = (counts) =>
  Object.fromEntries(
    [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

const COUNTED = Object.freeze([
  ["upward", "upward import"],
  ["crossProvider", "cross-provider import"],
  ["entry", "import past the entry file"],
]);

export const compareLayerBaseline = (facts, baseline) => {
  const failures = [];
  const lowerable = [];
  for (const unit of facts.undeclared)
    failures.push(
      `undeclared unit src/${unit}: add it to UNIT_LAYERS in scripts/lib/module-layers.mjs`,
    );
  for (const [kind, label] of COUNTED) {
    const observed = facts[kind] ?? {};
    const recorded = baseline[kind] ?? {};
    for (const [key, count] of Object.entries(observed)) {
      const allowed = recorded[key] ?? 0;
      if (count > allowed)
        failures.push(`${label} ${key}: ${count} imports, baseline ${allowed}`);
    }
    for (const [key, allowed] of Object.entries(recorded)) {
      const count = observed[key] ?? 0;
      if (count < allowed)
        lowerable.push(`${label} ${key}: ${count}, baseline ${allowed}`);
    }
  }
  const recordedCycles = new Set(baseline.cycles);
  for (const group of facts.cycles)
    if (!recordedCycles.has(group))
      failures.push(`mutual import not in baseline: ${group}`);
  const observedCycles = new Set(facts.cycles);
  for (const group of baseline.cycles)
    if (!observedCycles.has(group))
      lowerable.push(`recorded mutual import no longer present: ${group}`);
  return { failures, lowerable };
};

const lowerCounts = (observed = {}, recorded = {}) =>
  Object.fromEntries(
    Object.entries(recorded).flatMap(([key, allowed]) => {
      const count = Math.min(allowed, observed[key] ?? 0);
      return count > 0 ? [[key, count]] : [];
    }),
  );

export const lowerLayerBaseline = (facts, baseline) => ({
  upward: lowerCounts(facts.upward, baseline.upward),
  cycles: baseline.cycles.filter((group) => facts.cycles.includes(group)),
  crossProvider: lowerCounts(facts.crossProvider, baseline.crossProvider),
  entry: lowerCounts(facts.entry, baseline.entry),
});
