import type {
  UefiAnalysisService,
  ApktoolResourceAnalysisService,
  FlutterBuildAnalysisService,
  JebAnalysisService,
  PcapAnalysisService,
} from "../application/ProviderOperationServices.js";
import type { AdbDeviceAnalysisService } from "../application/adb/AdbDeviceAnalysisService.js";
import type { AnalysisSettings } from "../application/AnalysisSettings.js";
import type { ElectronFuseService } from "../application/electron/ElectronFuseService.js";
import { analysisSettingsConstraints } from "./analysisSettingsConstraints.js";
import type { ToolResultDelivery } from "./ToolResultDelivery.js";
import type { AndroidAnalysisService } from "../application/android/AndroidAnalysisService.js";
import {
  androidJniInspectionInputSchema,
  androidPackageInspectionInputSchema,
  androidReferencesInspectionInputSchema,
  androidSymbolInspectionInputSchemas,
} from "../domain/android/androidAnalysis.js";
import { dartAotInspectionInputSchema } from "../domain/flutter/flutterBuildAnalysis.js";
import { decodeAndroidResourcesRequestSchema } from "../contracts/apktool/apktoolToolContracts.js";
import {
  executeRetainedSummaryOperation,
  inspectAnalysisView,
  summarizeRetainedAnalysis,
} from "../application/analysisView/AnalysisViewService.js";
import type { AnalysisViewRetention } from "../application/analysisView/AnalysisViewRetention.js";
import { z } from "zod";
import { analysisViewSourceSchema } from "../domain/analysisView/analysisViewRequest.js";
import type { PacketCaptureService } from "../application/captures/PacketCaptureService.js";
import type { FirmwareAnalysisService } from "../application/firmware/FirmwareAnalysisService.js";
import { recordEvidenceSources } from "../application/investigation/recordEvidenceSources.js";
import type { JavaScriptRecoveryService } from "../application/javascript/JavaScriptRecoveryService.js";
import type { SignalRecordingService } from "../application/signals/SignalRecordingService.js";
import { OFFLINE_INSPECTION_TOOL_BINDINGS } from "./offlineInspectionToolBindings.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import type { WorkflowSession } from "../application/SessionWorkflowEvidence.js";
import type { WebModuleTraceService } from "../application/WebModuleTraceService.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { WebSourceLocationService } from "../application/WebSourceLocationService.js";
import { toolContract } from "../contracts/toolContracts.js";
import { redactExplicitFailure } from "../domain/explicitSensitiveFailure.js";
import { parseAnalysisInput } from "../application/AnalysisInput.js";
import { err, ok, type Result } from "../domain/result.js";
import { ownedJsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import {
  readGuidanceSection,
  searchGuidance,
} from "../application/GuidanceAccess.js";
import { captureSensitiveValues } from "../domain/webNetworkCapture.js";
import type { WebNetworkCaptureService } from "../application/WebNetworkCaptureService.js";
import type { FridaInstrumentationService } from "../application/frida/FridaInstrumentationService.js";
import {
  resolveRadare2CommandRequest,
  resolveRizinCommandRequest,
  type ReverseEngineeringService,
} from "../application/reverse/ReverseEngineeringService.js";
import type { ExternalMutationAdmission } from "./externalMutationAdmission.js";
import type { EvidenceCommand } from "./externalMutationToolHandler.js";
import {
  bindCutterTools,
  bindFridaTools,
  bindGdbTools,
  bindRadare2Tools,
  bindRadare2DebugTools,
  bindRizinDebugTools,
  type CutterToolOptions,
  type GdbToolOptions,
  type Radare2SessionToolOptions,
  type RizinDebugToolOptions,
} from "./debuggerToolBindings.js";
import {
  bindBrowserObservationTools,
  bindBrowserScenarioTools,
  bindElectronObservationTools,
  bindElectronScenarioTools,
  bindJavaScriptApplicationTools,
  bindJavaScriptRuntimeTools,
  type BrowserObservationToolOptions,
  type BrowserScenarioToolOptions,
  type ElectronObservationToolOptions,
  type ElectronScenarioToolOptions,
  type JavaScriptApplicationToolOptions,
  type JavaScriptRuntimeToolOptions,
} from "./browserToolBindings.js";
import {
  bindApplicationWorkflowTools,
  bindEnhancedWorkflowTools,
  bindManagedWorkflowTools,
  bindSessionDerivedTools,
  bindSessionRecordTools,
  type ApplicationWorkflowToolOptions,
  type SessionDerivedToolOptions,
} from "./sessionToolBindings.js";
import type { BinaryLayoutService } from "../application/binaryDiagnostics/BinaryLayoutService.js";
import { accessGuidedWorkflows } from "../application/GuidedWorkflowAccess.js";
import type { PromptContract } from "../contracts/promptContracts.js";
import { matchNativeFunctions } from "../application/native/NativeFunctionMatchingService.js";
import type { NativeMatchingAllowance } from "../config/nativeMatchingAllowance.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import type { WebRuntimeService } from "../application/WebRuntimeService.js";
import { exportWebScripts } from "../application/WebScriptExportService.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import { DeclaredValue, DetailedFailure } from "./contractToolHandler.js";
import type { DesktopBuildToolComputers } from "./desktopBuildDelivery.js";
import { bindDesktopBuildTools } from "./desktopBuildToolBindings.js";
import {
  getNavigationContext,
  inspectAddressContext,
  omitContextEvidenceForDelivery,
} from "../application/AnalysisContextQueries.js";
import { binaryTargetSummary } from "../application/binary/BinaryTargetSummary.js";
import {
  captureSessionProcessScenario,
  type ProcessSessionCaptureOptions,
} from "../application/process/ProcessSessionCapture.js";
import { openBinaryTargetSelection } from "../contracts/sessionLifecycleInputs.js";
import {
  contractServiceBindings,
  registerContractTools,
  type ContractToolBindings,
  type ContractToolDependencies,
} from "./contractToolBindings.js";
import type { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import type {
  ProviderOperation,
  ProviderOperationOptions,
} from "./providerOperationToolHandler.js";
import type { ToolContract } from "../contracts/toolContractTypes.js";
import { retainedSummaryDelivery } from "./retainedSummaryDelivery.js";
import {
  CLOSE_RETRY,
  closeWithProcessResources,
  resetCleanupRetry,
  type SessionLifecycleOptions,
} from "./sessionLifecycle.js";
import {
  reportOperationEnd,
  reportOperationStart,
} from "./operationProgress.js";
import {
  readSessionStatus,
  type SessionStatusToolOptions,
} from "./sessionStatusTool.js";
import { jsonValueResult } from "./jsonValueResult.js";

export interface AnalysisSettingsToolOptions {
  readonly settings: AnalysisSettings;
  readonly delivery: ToolResultDelivery;
}

export interface ReverseEngineeringToolOptions {
  readonly service: Pick<
    ReverseEngineeringService,
    | "inspectWithObjdump"
    | "executeRizinCommandValidated"
    | "executeRadare2CommandValidated"
    | "compareWithRadiff2"
    | "inspectWithRabin2"
    | "executeRasm2"
    | "inspectWithRafind2"
    | "executeRahash2"
    | "inspectWithRasign2"
    | "inspectWithRadare2"
    | "analyzeFunctionWithRadare2"
    | "retryCleanup"
  >;
  readonly session: ExternalMutationAdmission | undefined;
}

const prepareRizinCommand =
  (service: ReverseEngineeringToolOptions["service"]) =>
  async (input: unknown): Promise<Result<EvidenceCommand, AnalysisError>> => {
    const request = resolveRizinCommandRequest(input);
    if (!request.ok) return request;
    const cleanup = await service.retryCleanup("execute_rizin_command");
    if (!cleanup.ok) return cleanup;
    return ok((signal) =>
      service.executeRizinCommandValidated(request.value, { signal }),
    );
  };

const prepareRadare2Command =
  (service: ReverseEngineeringToolOptions["service"]) =>
  async (input: unknown): Promise<Result<EvidenceCommand, AnalysisError>> => {
    const request = resolveRadare2CommandRequest(input);
    if (!request.ok) return request;
    const cleanup = await service.retryCleanup("execute_radare2_command");
    if (!cleanup.ok) return cleanup;
    return ok((signal) =>
      service.executeRadare2CommandValidated(request.value, { signal }),
    );
  };

export interface NativeFunctionMatchingToolOptions {
  readonly session: BinarySessionPort;
  readonly allowance: () => Result<NativeMatchingAllowance, ConfigurationError>;
}

export interface ProviderOperationToolOptions extends ProviderOperationOptions {
  readonly contracts: readonly ToolContract<ProviderOperation>[];
}

export interface AnalysisViewToolOptions {
  readonly resources?: ArtifactResourceScope | undefined;
  readonly agentBudgetSeed?: string | undefined;
}

const transientViewPageSchema = z.looseObject({
  retain_page: z.literal(false),
});

const viewInputSourceSchema = z.looseObject({
  source: analysisViewSourceSchema,
});

const analysisViewOverflowSource = (input: unknown): JsonValue | undefined => {
  const parsed = viewInputSourceSchema.safeParse(input);
  return parsed.success && parsed.data.source.kind !== "inline"
    ? ownedJsonValueSchema.parse(parsed.data.source)
    : undefined;
};

type Bind<Service> = (
  service: Service,
  retention: AnalysisViewRetention,
) => ContractToolBindings;

const SERVICE_TOOL_BINDINGS = {
  ...OFFLINE_INSPECTION_TOOL_BINDINGS,
  packetCapture: ((service) => ({
    inspect_packet_capture: {
      admission: "application",
      run: (input, options) => service.inspect(input, options),
    },
    inspect_packet_fields: {
      admission: "sdk",
      run: (input, options) => service.inspectFields(input, options),
    },
  })) satisfies Bind<PacketCaptureService>,
  signalRecording: ((service) => ({
    decode_signal_recording: {
      admission: "application",
      run: (input, options) => service.decode(input, options),
    },
    inspect_signal_decoders: {
      admission: "sdk",
      run: (input, options) => service.inspectDecoders(input, options),
    },
  })) satisfies Bind<SignalRecordingService>,
  firmwareAnalysis: ((service) =>
    contractServiceBindings(service, [
      "inspect_firmware_regions",
      "extract_firmware",
    ])) satisfies Bind<FirmwareAnalysisService>,
  uefiAnalysis: ((service) => ({
    ...contractServiceBindings(service, ["inspect_uefi_nvram"]),
    inspect_uefi_firmware: {
      admission: "application",
      summary: (input, options) =>
        service.execute("inspect_uefi_firmware", input, options),
    },
    extract_uefi_firmware: {
      admission: "application",
      summary: (input, options) =>
        service.execute("extract_uefi_firmware", input, options),
    },
  })) satisfies Bind<UefiAnalysisService>,
  pcapAnalysis: ((service) => ({
    ...contractServiceBindings(service, ["inspect_pcap_client"]),
    inspect_pcap_capture: {
      admission: "application",
      summary: (input, options) =>
        service.execute("inspect_pcap_capture", input, options),
    },
  })) satisfies Bind<PcapAnalysisService>,
  flutterAnalysis: ((service, retention) => ({
    ...contractServiceBindings(service, ["identify_flutter_build"]),
    inspect_dart_aot: {
      admission: "sdk",
      run: (input, options) =>
        executeRetainedSummaryOperation(
          service,
          "inspect_dart_aot",
          dartAotInspectionInputSchema,
          input,
          retention,
          options,
        ),
    },
  })) satisfies Bind<FlutterBuildAnalysisService>,
  androidAnalysis: ((service, retention) => ({
    ...contractServiceBindings(
      service,
      ["search_android_classes"],
      "application",
    ),
    trace_android_references: {
      admission: "sdk",
      run: (input, options) =>
        executeRetainedSummaryOperation(
          service,
          "trace_android_references",
          androidReferencesInspectionInputSchema,
          input,
          retention,
          options,
        ),
    },
    inspect_android_package: {
      admission: "sdk",
      run: (input, options) =>
        executeRetainedSummaryOperation(
          service,
          "inspect_android_package",
          androidPackageInspectionInputSchema,
          input,
          retention,
          options,
        ),
    },
    inspect_android_jni_bindings: {
      admission: "sdk",
      run: (input, options) =>
        executeRetainedSummaryOperation(
          service,
          "inspect_android_jni_bindings",
          androidJniInspectionInputSchema,
          input,
          retention,
          options,
        ),
    },
    inspect_android_class: {
      admission: "sdk",
      run: (input, options) =>
        executeRetainedSummaryOperation(
          service,
          "inspect_android_class",
          androidSymbolInspectionInputSchemas.inspect_android_class,
          input,
          retention,
          options,
        ),
    },
    inspect_android_method: {
      admission: "sdk",
      run: (input, options) =>
        executeRetainedSummaryOperation(
          service,
          "inspect_android_method",
          androidSymbolInspectionInputSchemas.inspect_android_method,
          input,
          retention,
          options,
        ),
    },
  })) satisfies Bind<AndroidAnalysisService>,
  apktoolAnalysis: ((service, retention) => ({
    ...contractServiceBindings(service, ["inspect_apktool_client"]),
    decode_android_resources: {
      admission: "sdk",
      run: (input, options) =>
        executeRetainedSummaryOperation(
          service,
          "decode_android_resources",
          decodeAndroidResourcesRequestSchema,
          input,
          retention,
          options,
        ),
    },
  })) satisfies Bind<ApktoolResourceAnalysisService>,
  jebAnalysis: ((service) =>
    contractServiceBindings(service, [
      "inspect_jeb_client",
      "open_jeb_project",
      "list_jeb_units",
      "decompile_jeb_item",
    ])) satisfies Bind<JebAnalysisService>,
  adbDeviceAnalysis: ((service) =>
    contractServiceBindings(service, [
      "inspect_adb_client",
      "list_adb_devices",
      "inspect_adb_device",
      "list_adb_packages",
      "pull_adb_package",
      "read_adb_logcat",
      "inspect_adb_package",
      "pull_adb_file",
      "push_adb_file",
      "capture_adb_screen",
      "list_adb_processes",
      "list_adb_directory",
      "list_adb_features",
      "list_adb_services",
      "inspect_adb_display",
      "inspect_adb_window",
      "read_adb_setting",
      "collect_adb_bugreport",
      "resolve_adb_packages",
      "install_adb_package",
      "uninstall_adb_package",
      "start_adb_app",
      "start_adb_activity",
      "stop_adb_app",
    ])) satisfies Bind<AdbDeviceAnalysisService>,
  webModuleTrace: ((service) => ({
    trace_web_module_imports: {
      admission: "application",
      run: (input, options) => service.trace(input, options),
    },
  })) satisfies Bind<WebModuleTraceService>,
  webSourceLocation: ((service) => ({
    trace_web_source_location: {
      admission: "application",
      summary: (input, options) => service.trace(input, options),
    },
  })) satisfies Bind<WebSourceLocationService>,
  webNetworkCapture: ((service, retention) => {
    const contract = toolContract("inspect_web_network_capture");
    const delivery = retainedSummaryDelivery(contract.name, retention);
    return {
      inspect_web_network_capture: {
        admission: "application",
        run: async (rawInput, options) => {
          const parsed = parseAnalysisInput(
            contract.name,
            rawInput,
            contract.inputSchema,
          );
          if (!parsed.ok)
            return err(
              redactExplicitFailure(
                parsed.error,
                captureSensitiveValues(rawInput),
              ),
            );
          const { detail, ...input } = parsed.value;
          const parameters = detail === undefined ? {} : { detail };
          const ready = delivery.preflight(parameters);
          if (!ready.ok) return ready;
          const inspected = await service.inspect(input, options);
          return inspected.ok
            ? delivery.projectEvidence(parameters, inspected.value)
            : inspected;
        },
      },
    };
  }) satisfies Bind<WebNetworkCaptureService>,
  webRuntime: ((service) => ({
    observe_web_execution: {
      admission: "sdk",
      summary: (input, options) => service.observe(input, options),
    },
    inspect_web_event_listeners: {
      admission: "sdk",
      run: (input, options) => service.inspect(input, options),
    },
  })) satisfies Bind<WebRuntimeService>,
  webScripts: ((resources, retention) => ({
    export_web_scripts: {
      admission: "sdk",
      run: (rawInput, options) =>
        exportWebScripts(rawInput, resources, options, {
          lookup: retention.evidenceById,
          recordEvidence: retention.recordEvidence,
        }),
    },
  })) satisfies Bind<ArtifactResourceScope>,
  javascriptRecovery: ((service) => ({
    recover_javascript_sources: {
      admission: "sdk",
      run: (input, options) => service.recover(input, options),
    },
  })) satisfies Bind<JavaScriptRecoveryService>,
  guidance: ((resources) => ({
    search_guidance: {
      admission: "application",
      value: async (input) =>
        jsonValueResult(await searchGuidance(input, resources)),
    },
    read_guidance_section: {
      admission: "application",
      value: async (input) =>
        jsonValueResult(await readGuidanceSection(input, resources)),
    },
  })) satisfies Bind<ArtifactResourceScope>,
  cutter: bindCutterTools satisfies Bind<CutterToolOptions>,
  analysisSettings: (({ settings, delivery }) => ({
    inspect_analysis_settings: {
      admission: "sdk",
      value: async (input) => {
        const inspected = settings.inspect(input);
        return jsonValueResult(
          inspected.ok
            ? ok({
                ...inspected.value,
                constraints: analysisSettingsConstraints(delivery),
              })
            : inspected,
        );
      },
    },
    update_analysis_settings: {
      admission: "application",
      value: async (input) => jsonValueResult(settings.update(input)),
    },
  })) satisfies Bind<AnalysisSettingsToolOptions>,
  analysisView: (({ resources, agentBudgetSeed }, retention) => ({
    inspect_analysis_view: {
      admission: "application",
      viewSource: analysisViewOverflowSource,
      retainResult: (input) =>
        !transientViewPageSchema.safeParse(input).success,
      run: (input, { signal }) =>
        inspectAnalysisView(input, retention.evidenceById, {
          ...(signal === undefined ? {} : { signal }),
          ...(resources === undefined ? {} : { resources }),
          agentBudgetSeed,
        }),
    },
  })) satisfies Bind<AnalysisViewToolOptions>,
  sessionDerived:
    bindSessionDerivedTools satisfies Bind<SessionDerivedToolOptions>,
  managedWorkflows: bindManagedWorkflowTools satisfies Bind<BinarySessionPort>,
  applicationWorkflows:
    bindApplicationWorkflowTools satisfies Bind<ApplicationWorkflowToolOptions>,
  enhancedWorkflows: bindEnhancedWorkflowTools satisfies Bind<{
    readonly session: WorkflowSession | undefined;
  }>,
  sessionRecords:
    bindSessionRecordTools satisfies Bind<SessionDerivedToolOptions>,
  reverseEngineering: (({ service, session }, retention) => ({
    inspect_with_objdump: {
      admission: "sdk",
      run: (input, options) =>
        service.inspectWithObjdump(input, options, retention),
    },
    execute_rizin_command: {
      admission: "sdk",
      session,
      mutation: {
        kind: "evidence",
        retryCleanup: () => service.retryCleanup("execute_rizin_command"),
        prepare: prepareRizinCommand(service),
      },
    },
    execute_radare2_command: {
      admission: "sdk",
      session,
      mutation: {
        kind: "evidence",
        retryCleanup: () => service.retryCleanup("execute_radare2_command"),
        prepare: prepareRadare2Command(service),
      },
    },
    compare_with_radiff2: {
      admission: "sdk",
      run: (input, options) => service.compareWithRadiff2(input, options),
    },
    inspect_with_rabin2: {
      admission: "sdk",
      run: (input, options) => service.inspectWithRabin2(input, options),
    },
    execute_rasm2: {
      admission: "sdk",
      run: (input, options) => service.executeRasm2(input, options),
    },
    inspect_with_rafind2: {
      admission: "sdk",
      run: (input, options) => service.inspectWithRafind2(input, options),
    },
    execute_rahash2: {
      admission: "sdk",
      run: (input, options) => service.executeRahash2(input, options),
    },
    inspect_with_rasign2: {
      admission: "sdk",
      run: (input, options) => service.inspectWithRasign2(input, options),
    },
    inspect_with_radare2: {
      admission: "sdk",
      run: (input, options) => service.inspectWithRadare2(input, options),
    },
    analyze_function_with_radare2: {
      admission: "sdk",
      run: (input, options) =>
        service.analyzeFunctionWithRadare2(input, options),
    },
  })) satisfies Bind<ReverseEngineeringToolOptions>,
  rizinDebug: bindRizinDebugTools satisfies Bind<RizinDebugToolOptions>,
  radare2: bindRadare2Tools satisfies Bind<Radare2SessionToolOptions>,
  radare2Debug: bindRadare2DebugTools satisfies Bind<Radare2SessionToolOptions>,
  gdb: bindGdbTools satisfies Bind<GdbToolOptions>,
  browserObservation:
    bindBrowserObservationTools satisfies Bind<BrowserObservationToolOptions>,
  electronFuses: ((service) => ({
    inspect_electron_fuses: {
      admission: "application",
      run: (input, options) => service.inspect(input, options),
    },
  })) satisfies Bind<Pick<ElectronFuseService, "inspect">>,
  electronObservation:
    bindElectronObservationTools satisfies Bind<ElectronObservationToolOptions>,
  electronScenario:
    bindElectronScenarioTools satisfies Bind<ElectronScenarioToolOptions>,
  javascriptApplication:
    bindJavaScriptApplicationTools satisfies Bind<JavaScriptApplicationToolOptions>,
  frida: bindFridaTools satisfies Bind<FridaInstrumentationService>,
  binaryTarget: ((session) => ({
    open_binary: {
      admission: "sdk",
      value: async (input, { signal }) => {
        const snapshotPath = input.snapshot_path;
        const opened = await session.open(input.path, {
          signal,
          ...openBinaryTargetSelection(input),
          ...(input.provider_id === undefined
            ? {}
            : { providerId: input.provider_id }),
          ...(snapshotPath === undefined
            ? {}
            : {
                // Read inside the open's turn: calls issued after it must not
                // overtake a file read that precedes its place in the order.
                loadSnapshot: () =>
                  session.readAnalysisSnapshot(snapshotPath, signal),
              }),
        });
        return opened.ok
          ? ok(binaryTargetSummary(opened.value))
          : err(
              new DetailedFailure(opened.error, {
                selection_at_failure: opened.selection,
                target_at_open_completion: opened.targetAtCompletion,
                provider_id_at_open_completion: opened.providerIdAtCompletion,
              }),
            );
      },
    },
    open_bundle_resources: {
      admission: "sdk",
      value: async (input, { signal }) => {
        const opened = await session.openBundleResources(input.path, {
          signal,
        });
        return opened.ok
          ? ok({
              caller_path: opened.value.callerPath,
              canonical_path: opened.value.canonicalPath,
              info_plist_path: opened.value.infoPlistPath,
              layout: opened.value.layout,
              executable_sha256: opened.value.executableSha256,
            })
          : opened;
      },
    },
  })) satisfies Bind<BinarySessionPort>,
  analysisContext: ((_options: Readonly<Record<string, never>>) => ({
    get_navigation_context: {
      admission: "sdk",
      query: (input, analysis, { signal }) =>
        getNavigationContext(analysis, input, signal),
    },
    inspect_address_context: {
      admission: "sdk",
      query: async (input, analysis, { signal }) => {
        const inspected = await inspectAddressContext(analysis, input, signal);
        if (!inspected.ok) return inspected;
        const context = inspected.value;
        return ok(
          new DeclaredValue(context, {
            alternatives: (failure, budgetBytes) =>
              omitContextEvidenceForDelivery(context, failure, budgetBytes),
            overflow: {
              kind: "retained",
              next: {
                operation: "get_evidence_bundle",
                guidance:
                  "Call get_evidence_bundle with detail summary to discover retained facet observations, then export_evidence_bundle to inspect complete records. Some facets may not have been retained; a new analysis can differ.",
              },
            },
          }),
        );
      },
    },
  })) satisfies Bind<Readonly<Record<string, never>>>,
  processCapture: ((options) => ({
    capture_process_scenario: {
      admission: "sdk",
      completionProgress: "workflow",
      analyze: (input, _analysis, request) =>
        captureSessionProcessScenario(options, input, request),
    },
  })) satisfies Bind<ProcessSessionCaptureOptions>,
  sessionLifecycle: ((options) => {
    const { session } = options;
    const close = closeWithProcessResources(options);
    return {
      close_binary: {
        admission: "sdk",
        value: async (input, { progress }) => {
          const snapshotPath = input.snapshot_path;
          if (snapshotPath === undefined) {
            const closing = close(() =>
              session.close({ progress, cleanupRetry: CLOSE_RETRY }),
            );
            await reportOperationStart(progress, "close_binary");
            const closed = await closing;
            await reportOperationEnd(progress, "close_binary", closed.ok);
            return closed;
          }
          const closing = close(() =>
            session.closeWithSnapshot(snapshotPath, input.overwrite, {
              progress,
              cleanupRetry: CLOSE_RETRY,
            }),
          );
          await reportOperationStart(
            progress,
            "close_binary",
            "saving snapshot; closing provider",
          );
          const closed = await closing;
          await reportOperationEnd(progress, "close_binary", closed.ok);
          return closed.ok ? ok({ ...closed.value }) : closed;
        },
      },
      reset_investigation: {
        admission: "sdk",
        value: (input, { signal }) =>
          session.resetInvestigation({
            ...(input.save_path === undefined
              ? {}
              : { savePath: input.save_path }),
            overwrite: input.overwrite,
            signal,
            retryCleanup: resetCleanupRetry(options, "reset_investigation"),
          }),
      },
    };
  }) satisfies Bind<SessionLifecycleOptions>,
  sessionStatus: ((options) => ({
    binary_session: {
      admission: "sdk",
      value: (input, { context }) => readSessionStatus(options, input, context),
    },
  })) satisfies Bind<SessionStatusToolOptions>,
  nativeFunctionMatching: (({ session, allowance }) => {
    const evidenceById = session.evidenceForAnalysis.bind(session);
    const recordEvidence: BinarySessionPort["recordEvidence"] = (evidence) =>
      session.recordEvidence(evidence);
    return {
      match_native_functions: {
        admission: "sdk",
        run: async (input, options) => {
          const representationAllowance = allowance();
          if (!representationAllowance.ok) return representationAllowance;
          const result = await matchNativeFunctions(
            input,
            {
              ...options,
              representationAllowance: representationAllowance.value,
            },
            evidenceById,
          );
          if (!result.ok) return result;
          const recorded = recordEvidenceSources(
            recordEvidence,
            result.value.sources,
          );
          if (!recorded.ok) return recorded;
          return result.value.detail === "summary"
            ? summarizeRetainedAnalysis(result.value.evidence, {
                evidenceById,
                recordEvidence,
              })
            : ok(result.value.evidence);
        },
      },
    };
  }) satisfies Bind<NativeFunctionMatchingToolOptions>,
  binaryLayout: ((service, retention) => {
    const contract = toolContract("inspect_binary_layout");
    const delivery = retainedSummaryDelivery(contract.name, retention);
    return {
      inspect_binary_layout: {
        admission: "application",
        run: async (rawInput, options) => {
          const parsed = parseAnalysisInput(
            contract.name,
            rawInput,
            contract.inputSchema,
          );
          if (!parsed.ok) return parsed;
          const { detail, ...input } = parsed.value;
          const parameters = detail === undefined ? {} : { detail };
          const ready = delivery.preflight(parameters);
          if (!ready.ok) return ready;
          const inspected = await service.inspect(input, options);
          return inspected.ok
            ? delivery.projectEvidence(parameters, inspected.value)
            : inspected;
        },
      },
    };
  }) satisfies Bind<Pick<BinaryLayoutService, "inspect">>,
  browserScenario:
    bindBrowserScenarioTools satisfies Bind<BrowserScenarioToolOptions>,
  javascriptRuntime:
    bindJavaScriptRuntimeTools satisfies Bind<JavaScriptRuntimeToolOptions>,
  providerOperations: (({ contracts, ...options }): ContractToolBindings =>
    Object.fromEntries(
      contracts.map((contract) => [
        contract.name,
        {
          admission: "sdk",
          provider: { ...options, operation: contract.name },
        },
      ]),
    )) satisfies Bind<ProviderOperationToolOptions>,
  desktopBuild: bindDesktopBuildTools satisfies Bind<DesktopBuildToolComputers>,
  guidedWorkflows: ((prompts) => ({
    guided_workflows: {
      admission: "application",
      value: async (input) =>
        jsonValueResult(accessGuidedWorkflows(input, { contracts: prompts })),
    },
  })) satisfies Bind<readonly PromptContract[]>,
} as const;

type ServiceBindings = typeof SERVICE_TOOL_BINDINGS;

export type ToolServices = {
  readonly [Key in keyof ServiceBindings]: Parameters<ServiceBindings[Key]>[0];
};

export const serviceToolBindings = (
  services: Partial<ToolServices>,
  retention: AnalysisViewRetention,
): ContractToolBindings =>
  Object.assign(
    {},
    ...Object.entries(services).map(([key, service]) =>
      (SERVICE_TOOL_BINDINGS[key as keyof ServiceBindings] as Bind<unknown>)(
        service,
        retention,
      ),
    ),
  ) as ContractToolBindings;

export const registerServiceTools = (
  server: EvidenceMcpServer,
  services: Partial<ToolServices>,
  dependencies: ContractToolDependencies,
): void =>
  registerContractTools(
    server,
    serviceToolBindings(services, {
      recordEvidence: dependencies.recordEvidence,
      evidenceById: dependencies.evidenceById,
    }),
    dependencies,
  );
