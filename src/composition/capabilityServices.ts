import type { RequestAnalysisPort } from "../ports/AnalysisProvider.js";
import type { HostPlatform } from "../platform/HostPlatform.js";
import type { JvmRequest } from "../domain/jvm/jvmAnalysis.js";
import type { ApktoolRequest } from "../domain/apktool/apktoolResourceAnalysis.js";
import type { FlutterRequest } from "../domain/flutter/flutterBuildAnalysis.js";
import type { PcapRequest } from "../domain/pcap/pcapAnalysis.js";
import type { AdbRequest } from "../domain/adb/adbDeviceAnalysis.js";
import { createUefiAnalysisService } from "../application/ProviderOperationServices.js";
import type { UefiAnalysisPort } from "../ports/uefi/UefiAnalysisPort.js";
import { createUefiAnalysisProvider } from "./uefi.js";
import type { OptionalProviderLoadFailures } from "../ports/OptionalObservationProviders.js";
import {
  locateWiresharkTool,
  selectWiresharkTool,
} from "../pcap/PcapConfiguration.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import { CapabilityScope } from "../application/CapabilityScope.js";
import type {
  CapabilityAvailabilityFacts,
  OptionalAvailabilityFeatures,
} from "../application/CapabilityAvailability.js";
import {
  CAPABILITY_DECLARATIONS,
  type CapabilityDeclarationId,
} from "./capabilityDeclarations.js";
import { isAbsolute } from "node:path";
import { createGpuCodeObjectsService } from "./gpu.js";
import { createPacketCaptureService } from "./captures.js";
import { tsharkHostSupported } from "../captures/TsharkCaptureProvider.js";
import { createSignalRecordingService } from "./signals.js";
import { sigrokHostSupported } from "../signals/SigrokRecordingProvider.js";
import { wasmArtifactModule } from "./wasm.js";
import { apkSignatureModule } from "./apkSignature.js";
import { evmInterfaceModule } from "./evm.js";
import { createSolidityAbiPayloadService } from "./solidityAbiPayload.js";
import { createSolidityMetadataBindingService } from "./solidityMetadata.js";
import { createSoliditySourceMapService } from "./soliditySourceMap.js";
import {
  evmHostSupported,
  evmLimiterAvailability,
} from "../evm/EvmoleInterfaceProvider.js";
import { createSqliteDatabaseService } from "./sqlite.js";
import { createDesktopApplicationService } from "./desktop.js";
import { DesktopBuildComputers } from "../application/desktop/DesktopBuildComputers.js";
import { readHostFile } from "../desktop/HostFileRead.js";
import { createGoBinaryService } from "./go.js";
import { createRustBinaryService } from "./rust.js";
import { createBeamService } from "./erlang.js";
import { createV8CodeCacheService } from "./v8CodeCache.js";
import { createJvmDebugMetadataService } from "./jvmDebugMetadata.js";
import { createMavenGradleMetadataService } from "./mavenGradleMetadata.js";
import { createModelArtifactService } from "./model.js";
import { createIl2cppMetadataService } from "./il2cpp.js";
import { createLabviewArtifactService } from "./labview.js";
import { createElectronFuseService } from "./electronFuses.js";
import { createReleaseExposureService } from "./releaseExposure.js";
import { createPythonPycService } from "./pythonPyc.js";
import { createBamlService } from "./baml.js";
import { createProtobufDescriptorsService } from "./protobufDescriptors.js";
import { createManagedFeatureInventoryService } from "./managedFeatureInventory.js";
import { createDebPackageService } from "./debPackage.js";
import { createNugetNupkgService } from "./nugetNupkg.js";
import { createPythonWheelService } from "./pythonWheel.js";
import { createVsixPackageService } from "./vsixPackage.js";
import { createOciImageLayoutService } from "./ociImageLayout.js";
import { createYaraMatchesService } from "./yara.js";
import { createWebNetworkCaptureService } from "./webNetworkCaptures.js";
import { createWebSourceLocationService } from "./webSourceLocations.js";
import { createWebModuleTraceService } from "./webModules.js";
import { createWebRuntimeService } from "./webRuntime.js";
import { createJavaScriptRecoveryProvider } from "./javascriptRecovery.js";
import { wakaruHostSupported } from "../javascript/recovery/WakaruCommand.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { inspectOwnedProcessPrerequisites } from "../providers/ownedProcessAvailability.js";
import {
  loadProcessCapturePty,
  processCaptureHostRefusal,
} from "../process/capture/ProcessCaptureCapability.js";
import { createReverseEngineeringService } from "./reverseEngineering.js";
import type {
  ReverseEngineeringService,
  CommandProviderLaunchFailures,
} from "../application/reverse/ReverseEngineeringService.js";
import { FirmwareAnalysisService } from "../application/firmware/FirmwareAnalysisService.js";
import { createFirmwareAnalysisProvider } from "./firmware.js";
import { firmwareHostSupported } from "../firmware/FirmwareCommand.js";
import { createAndroidAnalysisProvider } from "./android.js";
import { createPcapAnalysisProvider } from "./pcap.js";
import { createFlutterBuildAnalysisProvider } from "./flutter.js";
import { createApktoolResourceAnalysisProvider } from "./apktool.js";
import { createJvmAnalysisProvider } from "./jvm.js";
import { createJebAnalysisProvider } from "./jeb.js";
import { createAdbDeviceAnalysisProvider } from "./adb.js";
import { createFridaInstrumentationProvider } from "./frida.js";
import { createCutterBridgeService } from "./cutter.js";
import {
  createGdbSessionManager,
  createRizinDebugSessionManager,
} from "./debuggerSessions.js";
import { Radare2SessionManager } from "../radare2/Radare2SessionManager.js";
import { probeRadare2SessionVersion } from "../radare2/Radare2Doctor.js";
import { persistentDebuggerHostSupported } from "../process/PersistentDebuggerHost.js";
import { pcapCaptureHostSupported } from "../domain/pcap/pcapAnalysis.js";
import { createPeLoadConfigService } from "./binaryDiagnostics/peLoadConfig.js";
import { createCppClassesService } from "./binaryDiagnostics/cppClasses.js";
import { createPeUnwindRangesService } from "./binaryDiagnostics/peUnwindRanges.js";
import { createMachoFunctionStartsService } from "./binaryDiagnostics/machoFunctionStarts.js";
import { createPeOverlayService } from "./binaryDiagnostics/peOverlay.js";
import { createBinaryHardeningService } from "./binaryDiagnostics/binaryHardening.js";
import { createPeCertificatesService } from "./binaryDiagnostics/peCertificates.js";
import { createPeImportsService } from "./binaryDiagnostics/peImports.js";
import { createNativeExportsService } from "./binaryDiagnostics/nativeExports.js";
import { createPeResourcesService } from "./binaryDiagnostics/peResources.js";
import { createUniffiLibraryService } from "./binaryDiagnostics/uniffiLibrary.js";
import { createWindowsMinidumpService } from "./binaryDiagnostics/windowsMinidump.js";
import { createWindowsShortcutService } from "./binaryDiagnostics/windowsShortcut.js";
import { createFirmwareArchitectureCandidatesService } from "./binaryDiagnostics/firmwareArchitectureCandidates.js";
import { createRecordedCrashService } from "./binaryDiagnostics/recordedCrash.js";
import { createBinaryLayoutService } from "./binaryDiagnostics/binaryLayout.js";
import { createDevicetreeService } from "./binaryDiagnostics/devicetree.js";
import { createEspNvsService } from "./binaryDiagnostics/espNvs.js";
import { createFirmwareMmioService } from "./binaryDiagnostics/firmwareMmio.js";
import { createFirmwareVectorTableService } from "./binaryDiagnostics/firmwareVectorTable.js";
import { createElfNotesService } from "./binaryDiagnostics/elfNotes.js";
import { createDelphiMapService } from "./binaryDiagnostics/delphiMap.js";
import { createDwarfUnitsService } from "./binaryDiagnostics/dwarfUnits.js";
import { createNativeToolchainService } from "./binaryDiagnostics/nativeToolchain.js";
import { createElfDebugLinkService } from "./binaryDiagnostics/elfDebugLink.js";
import { createNativeInitializersService } from "./binaryDiagnostics/nativeInitializers.js";
import { createElfUnwindRangesService } from "./binaryDiagnostics/elfUnwindRanges.js";
import { createAppleIpsService } from "./binaryDiagnostics/appleIps.js";
import { createProvisioningProfileService } from "./binaryDiagnostics/provisioningProfile.js";
import { createPrivacyManifestService } from "./binaryDiagnostics/privacyManifest.js";
import { createKernelModuleService } from "./binaryDiagnostics/kernelModule.js";
import { createElfDependenciesService } from "./binaryDiagnostics/elfDependencies.js";
import { createKernelBuildConfigService } from "./binaryDiagnostics/kernelBuildConfig.js";
import { pwntoolsHostSupported } from "../native/pwntools/PwntoolsDecoder.js";

import type { PacketCaptureService } from "../application/captures/PacketCaptureService.js";
import type { SignalRecordingService } from "../application/signals/SignalRecordingService.js";
import type { WasmArtifactService } from "../application/wasm/WasmArtifactService.js";
import type { ApkSignatureService } from "../application/apkSignature/ApkSignatureService.js";
import type { EvmInterfaceService } from "../application/evm/EvmInterfaceService.js";
import type { SqliteDatabaseService } from "../application/sqlite/SqliteDatabaseService.js";
import type { Il2cppMetadataService } from "../application/il2cpp/Il2cppMetadataService.js";
import type { GoBinaryService } from "../application/go/GoBinaryService.js";
import type { ElectronFuseService } from "../application/electron/ElectronFuseService.js";
import type { RustBinaryService } from "../application/rust/RustBinaryService.js";
import type { PythonPycService } from "../application/python/PythonPycService.js";
import type { BamlService } from "../application/managed/BamlService.js";
import type { ProtobufDescriptorsService } from "../application/managed/ProtobufDescriptorsService.js";
import type { ManagedFeatureInventoryService } from "../application/managed/ManagedFeatureInventoryService.js";
import type { DebPackageService } from "../application/deb/DebPackageService.js";
import type { NugetNupkgService } from "../application/nuget/NugetNupkgService.js";
import type { PythonWheelService } from "../application/python/PythonWheelService.js";
import type { VsixPackageService } from "../application/vsix/VsixPackageService.js";
import type { OciImageLayoutService } from "../application/oci/OciImageLayoutService.js";
import type { YaraMatchesService } from "../application/yara/YaraMatchesService.js";
import type { BeamService } from "../application/erlang/BeamService.js";
import type { V8CodeCacheService } from "../application/v8CodeCache/V8CodeCacheService.js";
import type { MavenGradleMetadataService } from "../application/java/MavenGradleMetadataService.js";
import type { RecordedCrashService } from "../application/binaryDiagnostics/RecordedCrashService.js";
import type { BinaryLayoutService } from "../application/binaryDiagnostics/BinaryLayoutService.js";
import type { BrowserObservationPort } from "../ports/BrowserObservationPort.js";
import type { BrowserScenarioCapturePort } from "../ports/BrowserScenarioCapturePort.js";
import type { ElectronActiveObservationPort } from "../ports/javascript/ElectronActiveObservationPort.js";
import type { ElectronObservationPort } from "../ports/javascript/ElectronObservationPort.js";
import type { JavaScriptRuntimeObservationPort } from "../ports/javascript/JavaScriptRuntimeObservationPort.js";
import type { FridaInstrumentationPort } from "../ports/frida/FridaInstrumentationPort.js";
import type { WebModuleTraceService } from "../application/WebModuleTraceService.js";
import type { WebSourceLocationService } from "../application/WebSourceLocationService.js";
import type { WebRuntimeService } from "../application/WebRuntimeService.js";
import type { WebNetworkCaptureService } from "../application/WebNetworkCaptureService.js";
import type { JavaScriptRecoveryPort } from "../ports/javascript/JavaScriptRecoveryPort.js";
import type { FirmwareAnalysisPort } from "../ports/firmware/FirmwareAnalysisPort.js";
import type { AndroidAnalysisPort } from "../ports/android/AndroidAnalysisPort.js";
import type { JebAnalysisPort } from "../ports/jeb/JebAnalysisPort.js";
import type { BuildSettle } from "../application/desktop/DesktopBuildSettle.js";
import type { BuildComputerDefaults } from "../desktop/BuildComputerEnvironment.js";
import type { ComputerStartTiming } from "../desktop/AgentEnvComputer.js";

export interface CapabilityServiceOptions {
  readonly packetCapture?: PacketCaptureService;
  readonly signalRecording?: SignalRecordingService;
  readonly wasmArtifact?: WasmArtifactService;
  readonly apkSignature?: ApkSignatureService;
  readonly evmInterface?: EvmInterfaceService;
  readonly sqliteDatabase?: SqliteDatabaseService;
  readonly binaryLayout?: BinaryLayoutService;
  readonly goBinary?: GoBinaryService;
  readonly il2cppMetadata?: Il2cppMetadataService;
  readonly rustBinary?: RustBinaryService;
  readonly pythonPyc?: PythonPycService;
  readonly baml?: BamlService;
  readonly protobufDescriptors?: ProtobufDescriptorsService;
  readonly managedFeatureInventory?: ManagedFeatureInventoryService;
  readonly debPackage?: DebPackageService;
  readonly nugetNupkg?: NugetNupkgService;
  readonly pythonWheel?: PythonWheelService;
  readonly vsixPackage?: VsixPackageService;
  readonly ociImageLayout?: OciImageLayoutService;
  readonly yaraMatches?: YaraMatchesService;
  readonly erlangBeam?: BeamService;
  readonly v8CodeCache?: V8CodeCacheService;
  readonly mavenGradleMetadata?: MavenGradleMetadataService;
  readonly electronFuses?: ElectronFuseService;
  readonly recordedCrash?: RecordedCrashService;
  readonly uefiAnalysis?: UefiAnalysisPort;
  readonly firmwareAnalysis?: FirmwareAnalysisPort;
  readonly javascriptRecovery?: JavaScriptRecoveryPort;
  readonly webModuleTrace?: WebModuleTraceService;
  readonly webSourceLocation?: WebSourceLocationService;
  readonly webRuntime?: WebRuntimeService;
  readonly webNetworkCapture?: WebNetworkCaptureService;
  readonly androidAnalysis?: AndroidAnalysisPort;
  readonly apktoolAnalysis?: RequestAnalysisPort<ApktoolRequest>;
  readonly pcapAnalysis?: RequestAnalysisPort<PcapRequest>;
  readonly flutterAnalysis?: RequestAnalysisPort<FlutterRequest>;
  readonly jvmAnalysis?: RequestAnalysisPort<JvmRequest>;
  readonly jebAnalysis?: JebAnalysisPort;
  readonly adbDeviceAnalysis?: RequestAnalysisPort<AdbRequest>;
  readonly browserObservation?: BrowserObservationPort;
  readonly browserScenarioCapture?: BrowserScenarioCapturePort;
  readonly electronObservation?: ElectronObservationPort;
  readonly optionalObservationProviderOwner?: "server" | "caller";
  readonly optionalProviderLoadFailures?: OptionalProviderLoadFailures;
  readonly electronActiveObservation?: ElectronActiveObservationPort;
  readonly javascriptRuntimeObservation?: JavaScriptRuntimeObservationPort;
  readonly fridaInstrumentation?: FridaInstrumentationPort;
  readonly desktopBuildSettle?: BuildSettle;
  readonly desktopBuildDefaults?: BuildComputerDefaults;
  readonly desktopBuildStartTiming?: ComputerStartTiming;
  readonly reverseEngineering?: ReverseEngineeringService;
}

const TSHARK_AVAILABILITY_CACHE_MS = 1_000;

const tsharkLocatable = (environment: Readonly<NodeJS.ProcessEnv>): boolean => {
  try {
    return (
      locateWiresharkTool(
        selectWiresharkTool(environment, "tshark"),
        environment,
      ) !== undefined
    );
  } catch {
    return false;
  }
};

export interface CapabilityHostContext {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly providerEnvironment: Readonly<NodeJS.ProcessEnv>;
  readonly settings: AnalysisSettingsReader;
  readonly options: CapabilityServiceOptions;
  readonly host: HostPlatform;
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
}

interface CapabilityInstance<Value> {
  readonly value: Value;
  readonly close: () => Promise<void>;
  readonly ownership: "host" | "caller";
  readonly availability?: CapabilityAvailabilityFacts;
}

const capability =
  <Value>(
    create: (context: CapabilityHostContext) => Value,
    close: (value: Value) => Promise<void>,
    observe?: (
      context: CapabilityHostContext,
      value: Value,
    ) => CapabilityAvailabilityFacts,
    ownership: (context: CapabilityHostContext) => "host" | "caller" = () =>
      "host",
  ) =>
  (context: CapabilityHostContext): CapabilityInstance<Value> => {
    const value = create(context);
    return {
      value,
      close: () => close(value),
      ownership: ownership(context),
      ...(observe === undefined
        ? {}
        : { availability: observe(context, value) }),
    };
  };

const service = <Value extends { close(): Promise<void> }>(
  create: (context: CapabilityHostContext) => Value,
  observe?: (
    context: CapabilityHostContext,
    value: Value,
  ) => CapabilityAvailabilityFacts,
) => capability(create, (value) => value.close(), observe);

const outsideHost = (injected: unknown, supported: boolean): boolean =>
  injected === undefined && !supported;
const configuredPwntools = (context: CapabilityHostContext): boolean =>
  pwntoolsHostSupported(context.platform, context.arch) &&
  isAbsolute(context.environment.REA_PWNTOOLS_PYTHON ?? "");
const sharedObservationOwnership = (context: CapabilityHostContext) =>
  context.options.optionalObservationProviderOwner === "caller"
    ? "caller"
    : "host";
const closeObservation = (value: { close?: () => Promise<void> } | undefined) =>
  value?.close?.() ?? Promise.resolve();

const modules = {
  wasmArtifact: service(
    ({ environment, options, settings }) =>
      wasmArtifactModule.create(environment, options.wasmArtifact, settings),
    ({ environment, options }) => ({
      optionalFeatures: {
        wasmArtifactEnabled:
          options.wasmArtifact !== undefined ||
          isAbsolute(environment.REA_WABT_BIN_DIRECTORY ?? ""),
      },
    }),
  ),
  apkSignature: service(({ environment, options }) =>
    apkSignatureModule.create(environment, options.apkSignature),
  ),
  soliditySourceMap: service(() => createSoliditySourceMapService()),
  solidityAbiPayload: service(() => createSolidityAbiPayloadService()),
  solidityMetadata: service(() => createSolidityMetadataBindingService()),
  evmInterface: service(
    ({ environment, options, platform, arch }) =>
      options.evmInterface ??
      evmInterfaceModule.create(environment, { platform, architecture: arch }),
    ({ environment, options, platform, arch }) => ({
      hostUnsupported: {
        evmInterface: outsideHost(
          options.evmInterface,
          evmHostSupported(platform, arch),
        ),
      },
      optionalFeatures: {
        evmInterfaceEnabled:
          options.evmInterface !== undefined ||
          evmHostSupported(platform, arch),
      },
      ...(options.evmInterface !== undefined ||
      !evmHostSupported(platform, arch)
        ? {}
        : {
            probes: {
              evmLimiterAvailability: (signal: AbortSignal) =>
                evmLimiterAvailability(environment, { platform, arch, signal }),
            },
          }),
    }),
  ),
  sqliteDatabase: service(
    ({ environment, options }) =>
      options.sqliteDatabase ?? createSqliteDatabaseService(environment),
  ),
  binaryLayout: service(
    ({ environment, options, platform, arch }) =>
      options.binaryLayout ??
      createBinaryLayoutService(environment, { platform, architecture: arch }),
    (context) => ({
      hostUnsupported: {
        binaryLayout: outsideHost(
          context.options.binaryLayout,
          pwntoolsHostSupported(context.platform, context.arch),
        ),
      },
      optionalFeatures: {
        binaryLayoutEnabled:
          context.options.binaryLayout !== undefined ||
          configuredPwntools(context),
      },
    }),
  ),
  recordedCrash: service(
    ({ environment, options, platform, arch }) =>
      options.recordedCrash ??
      createRecordedCrashService(environment, {
        platform,
        architecture: arch,
      }),
    (context) => ({
      hostUnsupported: {
        recordedCrash: outsideHost(
          context.options.recordedCrash,
          pwntoolsHostSupported(context.platform, context.arch),
        ),
      },
      optionalFeatures: {
        recordedCrashEnabled:
          context.options.recordedCrash !== undefined ||
          configuredPwntools(context),
      },
    }),
  ),
  webSourceLocation: service(
    ({ environment, options }) =>
      options.webSourceLocation ??
      createWebSourceLocationService(environment, true),
  ),
  webModuleTrace: service(
    ({ environment, options }) =>
      options.webModuleTrace ?? createWebModuleTraceService(environment),
    ({ environment, options }) => ({
      optionalFeatures: {
        webModuleResolutionEnabled:
          options.webModuleTrace !== undefined ||
          isAbsolute(environment.REA_BROWSER_EXECUTABLE ?? ""),
      },
    }),
  ),
  desktopApplication: service(() => createDesktopApplicationService()),
  desktopBuildComputers: capability(
    ({ providerEnvironment, options }) =>
      new DesktopBuildComputers(
        providerEnvironment,
        readHostFile,
        options.desktopBuildSettle,
        options.desktopBuildDefaults,
        options.desktopBuildStartTiming,
      ),
    (value) => value.closeAll(),
  ),
  goBinary: service(
    ({ options }) => options.goBinary ?? createGoBinaryService(),
  ),
  rustBinary: service(
    ({ options }) => options.rustBinary ?? createRustBinaryService(),
  ),
  erlangBeam: service(
    ({ options }) => options.erlangBeam ?? createBeamService(),
  ),
  v8CodeCache: service(
    ({ options }) => options.v8CodeCache ?? createV8CodeCacheService(),
  ),
  mavenGradleMetadata: service(
    ({ options }) =>
      options.mavenGradleMetadata ?? createMavenGradleMetadataService(),
  ),
  jvmDebugMetadata: service(({ environment }) =>
    createJvmDebugMetadataService(environment),
  ),
  modelArtifact: service(() => createModelArtifactService()),
  gpuCodeObjects: service(() => createGpuCodeObjectsService()),
  il2cppMetadata: service(
    ({ options }) => options.il2cppMetadata ?? createIl2cppMetadataService(),
  ),
  peResources: service(() => createPeResourcesService()),
  uniffiLibrary: service(() => createUniffiLibraryService()),
  labviewArtifact: service(() => createLabviewArtifactService()),
  nativeExports: service(() => createNativeExportsService()),
  devicetree: service(() => createDevicetreeService()),
  espNvs: service(() => createEspNvsService()),
  firmwareMmio: service(() => createFirmwareMmioService()),
  firmwareVectorTable: service(() => createFirmwareVectorTableService()),
  elfNotes: service(() => createElfNotesService()),
  dwarfUnits: service(() => createDwarfUnitsService()),
  delphiMap: service(() => createDelphiMapService()),
  nativeToolchain: service(() => createNativeToolchainService()),
  elfDebugLink: service(() => createElfDebugLinkService()),
  nativeInitializers: service(() => createNativeInitializersService()),
  elfUnwindRanges: service(() => createElfUnwindRangesService()),
  appleIps: service(() => createAppleIpsService()),
  provisioningProfile: service(() => createProvisioningProfileService()),
  privacyManifest: service(() => createPrivacyManifestService()),
  kernelModule: service(() => createKernelModuleService()),
  elfDependencies: service(() => createElfDependenciesService()),
  kernelBuildConfig: service(() => createKernelBuildConfigService()),
  peLoadConfig: service(() => createPeLoadConfigService()),
  peOverlay: service(() => createPeOverlayService()),
  cppClasses: service(() => createCppClassesService()),
  peUnwindRanges: service(() => createPeUnwindRangesService()),
  machoFunctionStarts: service(() => createMachoFunctionStartsService()),
  binaryHardening: service(() => createBinaryHardeningService()),
  peCertificates: service(() => createPeCertificatesService()),
  peImports: service(() => createPeImportsService()),
  windowsMinidump: service(() => createWindowsMinidumpService()),
  windowsShortcut: service(() => createWindowsShortcutService()),
  firmwareArchitectureCandidates: service(() =>
    createFirmwareArchitectureCandidatesService(),
  ),
  electronFuses: service(
    ({ options }) => options.electronFuses ?? createElectronFuseService(),
  ),
  releaseExposure: service(({ environment, settings }) =>
    createReleaseExposureService(environment, settings),
  ),
  pythonPyc: service(
    ({ options }) => options.pythonPyc ?? createPythonPycService(),
  ),
  baml: service(({ options }) => options.baml ?? createBamlService()),
  protobufDescriptors: service(
    ({ options }) =>
      options.protobufDescriptors ?? createProtobufDescriptorsService(),
  ),
  managedFeatureInventory: service(
    ({ options }) =>
      options.managedFeatureInventory ?? createManagedFeatureInventoryService(),
  ),
  debPackage: service(
    ({ options }) => options.debPackage ?? createDebPackageService(),
  ),
  nugetNupkg: service(
    ({ options }) => options.nugetNupkg ?? createNugetNupkgService(),
  ),
  pythonWheel: service(
    ({ options }) => options.pythonWheel ?? createPythonWheelService(),
  ),
  vsixPackage: service(
    ({ options }) => options.vsixPackage ?? createVsixPackageService(),
  ),
  ociImageLayout: service(
    ({ options }) => options.ociImageLayout ?? createOciImageLayoutService(),
  ),
  yaraMatches: service(
    ({ environment, options, platform, settings }) =>
      options.yaraMatches ??
      createYaraMatchesService(environment, settings, platform),
  ),
  webNetworkCapture: service(
    ({ environment, options, settings }) =>
      options.webNetworkCapture ??
      createWebNetworkCaptureService(environment, settings),
  ),
  javascriptRecovery: capability(
    ({ environment, options, platform, arch }) =>
      options.javascriptRecovery ??
      createJavaScriptRecoveryProvider(environment, undefined, {
        platform,
        architecture: arch,
      }),
    (value) => value.close?.() ?? Promise.resolve(),
    ({ environment, options, platform, arch }) => ({
      hostUnsupported: {
        javascriptRecovery: outsideHost(
          options.javascriptRecovery,
          wakaruHostSupported(platform, arch),
        ),
      },
      optionalFeatures: {
        javascriptRecoveryEnabled:
          options.javascriptRecovery !== undefined ||
          (wakaruHostSupported(platform, arch) &&
            isAbsolute(environment.REA_WAKARU_COMMAND ?? "")),
      },
    }),
  ),
  artifactResources: service(
    () => new ArtifactResourceScope(),
    ({ host }, resources) => ({
      probes: {
        processPrerequisites: async (signal, tools) => {
          const capture =
            tools.capture &&
            processCaptureHostRefusal(host.platform) === undefined;
          if (!capture && !tools.javascript) return {};
          const ownedProcessAvailability =
            await inspectOwnedProcessPrerequisites(
              host,
              resources,
              signal,
              "binary_session",
            );
          if (ownedProcessAvailability !== undefined)
            return { ownedProcessAvailability };
          if (!capture) return {};
          const pty = await loadProcessCapturePty();
          return pty.ok
            ? {}
            : {
                processCapturePtyFailure:
                  pty.error.remediationAction ?? pty.error.reason,
              };
        },
      },
    }),
  ),
  reverseEngineering: service(
    ({ providerEnvironment, options }) =>
      options.reverseEngineering ??
      createReverseEngineeringService(providerEnvironment),
    (_context, value) => ({
      observeCommandProviderFailures: () => value.observedLaunchFailures(),
    }),
  ),
  firmwareAnalysis: service(
    ({ environment, options, platform, arch }) =>
      new FirmwareAnalysisService(
        options.firmwareAnalysis ??
          createFirmwareAnalysisProvider(environment, undefined, {
            platform,
            architecture: arch,
          }),
      ),
    ({ environment, options, platform }) => ({
      hostUnsupported: {
        firmwareInspection: outsideHost(
          options.firmwareAnalysis,
          firmwareHostSupported(platform),
        ),
        firmwareExtraction: outsideHost(
          options.firmwareAnalysis,
          firmwareHostSupported(platform),
        ),
      },
      optionalFeatures: {
        firmwareInspectionEnabled:
          options.firmwareAnalysis !== undefined ||
          (firmwareHostSupported(platform) &&
            isAbsolute(environment.REA_BINWALK_COMMAND ?? "")),
        firmwareExtractionEnabled:
          options.firmwareAnalysis !== undefined ||
          (firmwareHostSupported(platform) &&
            isAbsolute(environment.REA_UNBLOB_COMMAND ?? "")),
      },
    }),
  ),
  uefiAnalysis: service(({ options }) =>
    createUefiAnalysisService(
      options.uefiAnalysis ?? createUefiAnalysisProvider(),
    ),
  ),
  gdbSessions: capability(
    ({ providerEnvironment, platform }) =>
      createGdbSessionManager(providerEnvironment, { platform }),
    (value) => value.closeAll(),
    ({ platform }) => ({
      hostUnsupported: {
        persistentDebugger: !persistentDebuggerHostSupported(platform),
      },
    }),
  ),
  rizinDebugSessions: capability(
    ({ providerEnvironment, platform }) =>
      createRizinDebugSessionManager(providerEnvironment, { platform }),
    (value) => value.closeAll(),
  ),
  radare2Sessions: capability(
    ({ providerEnvironment }) =>
      new Radare2SessionManager(providerEnvironment, {
        versionCheck: (executable, signal) =>
          probeRadare2SessionVersion(providerEnvironment, executable, signal),
      }),
    (value) => value.closeAll(),
  ),
  radare2DebugSessions: capability(
    ({ providerEnvironment, platform }) =>
      new Radare2SessionManager(providerEnvironment, {
        debug: true,
        platform,
        versionCheck: (executable, signal) =>
          probeRadare2SessionVersion(
            providerEnvironment,
            executable,
            signal,
            "start_radare2_debug_session",
          ),
      }),
    (value) => value.closeAll(),
  ),
  android: service(
    ({ environment, options, settings }) =>
      options.androidAnalysis ??
      createAndroidAnalysisProvider(environment, undefined, settings),
    (_context, value) => ({
      probes: {
        androidAnalysisAvailability: (signal: AbortSignal) =>
          value.inspectAvailability(signal),
      },
    }),
  ),
  pcap: service(
    ({ environment, options, platform }) =>
      options.pcapAnalysis ?? createPcapAnalysisProvider(environment, platform),
    ({ options, platform }) => ({
      hostUnsupported: {
        pcapCapture: outsideHost(
          options.pcapAnalysis,
          pcapCaptureHostSupported(platform),
        ),
      },
    }),
  ),
  flutter: service(
    ({ environment, options, settings }) =>
      options.flutterAnalysis ??
      createFlutterBuildAnalysisProvider(environment, settings),
  ),
  fridaInstrumentation: capability(
    ({ options }) =>
      options.fridaInstrumentation ?? createFridaInstrumentationProvider(),
    (value) => value.closeAll(),
    ({ options }, value) => ({
      observeProviderLoadFailures: () => {
        const failure =
          options.optionalProviderLoadFailures?.fridaInstrumentation ??
          value.availabilityFailure?.();
        return failure === undefined ? {} : { fridaInstrumentation: failure };
      },
    }),
  ),
  packetCapture: service(
    ({ environment, options, platform }) =>
      options.packetCapture ??
      createPacketCaptureService(environment, platform),
    ({ environment, options, platform }) => {
      let cached:
        | {
            readonly command: string | undefined;
            readonly path: string | undefined;
            readonly pathExt: string | undefined;
            readonly locatable: boolean;
            readonly expiresAt: number;
          }
        | undefined;
      const locatable = (): boolean => {
        const command = environment.REA_TSHARK_COMMAND;
        const path = environment.PATH;
        const pathExt = environment.PATHEXT;
        const now = performance.now();
        if (
          cached === undefined ||
          cached.command !== command ||
          cached.path !== path ||
          cached.pathExt !== pathExt ||
          now >= cached.expiresAt
        ) {
          cached = {
            command,
            path,
            pathExt,
            locatable: tsharkLocatable(environment),
            expiresAt: now + TSHARK_AVAILABILITY_CACHE_MS,
          };
        }
        return cached.locatable;
      };
      return {
        hostUnsupported: {
          packetCapture: outsideHost(
            options.packetCapture,
            tsharkHostSupported(platform),
          ),
        },
        observeOptionalFeatures: () => ({
          packetCaptureEnabled:
            options.packetCapture !== undefined ||
            (tsharkHostSupported(platform) && locatable()),
        }),
      };
    },
  ),
  signalRecording: service(
    ({ environment, options, platform }) =>
      options.signalRecording ??
      createSignalRecordingService(environment, platform),
    ({ environment, options, platform }) => ({
      hostUnsupported: {
        signalRecording: outsideHost(
          options.signalRecording,
          sigrokHostSupported(platform),
        ),
      },
      optionalFeatures: {
        signalRecordingEnabled:
          options.signalRecording !== undefined ||
          (sigrokHostSupported(platform) &&
            isAbsolute(environment.REA_SIGROK_COMMAND ?? "")),
      },
    }),
  ),
  webRuntime: capability(
    ({ options }) => options.webRuntime ?? createWebRuntimeService(),
    (value) => value.provider.close?.() ?? Promise.resolve(),
  ),
  apktool: service(
    ({ environment, options, platform }) =>
      options.apktoolAnalysis ??
      createApktoolResourceAnalysisProvider(environment, platform),
    (_context, value) => ({
      probes: {
        apktoolAnalysisAvailability: (signal: AbortSignal) =>
          value.inspectAvailability(signal),
      },
    }),
  ),
  jvm: service(
    ({ environment, options }) =>
      options.jvmAnalysis ?? createJvmAnalysisProvider(environment),
    (_context, value) => ({
      probes: {
        jvmAnalysisAvailability: (signal: AbortSignal) =>
          value.inspectAvailability(signal),
      },
    }),
  ),
  jeb: service(
    ({ environment, options }) =>
      options.jebAnalysis ?? createJebAnalysisProvider(environment),
    (_context, value) => ({
      probes: {
        jebAnalysisAvailability: (signal: AbortSignal) =>
          value.inspectAvailability(signal),
      },
    }),
  ),
  adbDevice: service(
    ({ environment, options, platform }) =>
      options.adbDeviceAnalysis ??
      createAdbDeviceAnalysisProvider(environment, platform),
    (_context, value) => ({
      probes: {
        adbAnalysisAvailability: (signal: AbortSignal) =>
          value.inspectAvailability(signal),
      },
    }),
  ),
  cutter: service(({ providerEnvironment, settings }) =>
    createCutterBridgeService(providerEnvironment, { read: settings }),
  ),
  browserObservation: capability(
    ({ options }) => options.browserObservation,
    closeObservation,
    ({ options }) => ({
      optionalFeatures: {
        browserObservationEnabled: options.browserObservation !== undefined,
      },
    }),
    sharedObservationOwnership,
  ),
  browserScenarioCapture: capability(
    ({ options }) => options.browserScenarioCapture,
    closeObservation,
    ({ options }) => ({
      optionalFeatures: {
        browserScenarioEnabled: options.browserScenarioCapture !== undefined,
      },
    }),
    sharedObservationOwnership,
  ),
  electronObservation: capability(
    ({ options }) => options.electronObservation,
    closeObservation,
    ({ options }) => ({
      optionalFeatures: {
        electronObservationEnabled: options.electronObservation !== undefined,
      },
    }),
    sharedObservationOwnership,
  ),
  electronActiveObservation: capability(
    ({ options }) => options.electronActiveObservation,
    closeObservation,
    ({ options }) => ({
      optionalFeatures: {
        electronAutomationEnabled:
          options.electronActiveObservation !== undefined,
      },
    }),
    sharedObservationOwnership,
  ),
  javascriptRuntimeObservation: capability(
    ({ options }) => options.javascriptRuntimeObservation,
    closeObservation,
    ({ options }) => ({
      optionalFeatures: {
        v8InspectorObservationEnabled:
          options.javascriptRuntimeObservation !== undefined,
      },
    }),
    sharedObservationOwnership,
  ),
} satisfies Partial<
  Record<
    CapabilityDeclarationId,
    (context: CapabilityHostContext) => CapabilityInstance<unknown>
  >
>;

export type CapabilityServices = {
  readonly [Key in keyof typeof modules]: ReturnType<
    (typeof modules)[Key]
  >["value"];
};

export const createCapabilityServices = (
  hostContext: Omit<CapabilityHostContext, "platform" | "arch">,
) => {
  const context: CapabilityHostContext = {
    ...hostContext,
    platform: hostContext.host.platform,
    arch: hostContext.host.architecture,
  };
  const scope = new CapabilityScope();
  const hostUnsupported: NonNullable<
    CapabilityAvailabilityFacts["hostUnsupported"]
  > = {};
  const optionalFeatures: NonNullable<
    CapabilityAvailabilityFacts["optionalFeatures"]
  > = {};
  const probes: NonNullable<CapabilityAvailabilityFacts["probes"]> = {};
  const failureObservers: (() => OptionalProviderLoadFailures)[] = [];
  const commandFailureObservers: (() => CommandProviderLaunchFailures)[] = [];
  const optionalFeatureObservers: (() => OptionalAvailabilityFeatures)[] = [];
  const availability = { hostUnsupported, optionalFeatures };
  const services = Object.fromEntries(
    Object.entries(modules).map(([id, create]) => {
      const instance = create(context);
      const declaration = CAPABILITY_DECLARATIONS[id as keyof typeof modules];
      if (declaration === undefined)
        throw new Error(`Undeclared capability ${id}`);
      Object.assign(
        availability.hostUnsupported,
        instance.availability?.hostUnsupported,
      );
      Object.assign(
        availability.optionalFeatures,
        instance.availability?.optionalFeatures,
      );
      Object.assign(probes, instance.availability?.probes);
      const observeFailure = instance.availability?.observeProviderLoadFailures;
      if (observeFailure !== undefined) failureObservers.push(observeFailure);
      const observeCommandFailure =
        instance.availability?.observeCommandProviderFailures;
      if (observeCommandFailure !== undefined)
        commandFailureObservers.push(observeCommandFailure);
      const observeOptional = instance.availability?.observeOptionalFeatures;
      if (observeOptional !== undefined)
        optionalFeatureObservers.push(observeOptional);
      return [
        id,
        instance.ownership === "host"
          ? scope.own(id, instance.value, instance.close)
          : instance.value,
      ];
    }),
  ) as CapabilityServices;
  return {
    services,
    availability,
    probes,
    observeProviderLoadFailures: (): OptionalProviderLoadFailures =>
      Object.assign({}, ...failureObservers.map((observe) => observe())),
    observeCommandProviderFailures: (): CommandProviderLaunchFailures =>
      Object.assign({}, ...commandFailureObservers.map((observe) => observe())),
    observeOptionalFeatures: (): OptionalAvailabilityFeatures =>
      Object.assign(
        {},
        ...optionalFeatureObservers.map((observe) => observe()),
      ),
    createManagedBinarySession: async () => {
      const { createManagedBinarySession } =
        await import("./managedSession.js");
      return createManagedBinarySession();
    },
    createArtifactPathInspection: async () => {
      const { createArtifactPathInspection } =
        await import("./artifactSession.js");
      return createArtifactPathInspection(
        context.providerEnvironment,
        context.platform,
        context.settings,
      );
    },
    close: () => scope.close(),
  };
};
