import {
  ConfigurationError,
  type ConfigurationSettingIssue,
} from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  inspectAnalysisSettingSeeds,
  launchAnalysisSetting,
} from "./analysisSettings.js";
import type { AnalysisSettingId } from "../domain/analysisSettings.js";
import {
  analysisSettingDefinition,
  analysisSettingIds,
} from "../domain/analysisSettingDefinitions.js";
import { parseRuntimeEnvironment } from "./environment.js";
import { providerStartupTimeoutSchema } from "./providerStartupTimeout.js";
import {
  DEFAULT_BINARY_NINJA_STARTUP_TIMEOUT_MS,
  DEFAULT_BINARY_NINJA_MAX_REPLY_BYTES,
  DEFAULT_GHIDRA_STARTUP_TIMEOUT_MS,
  DEFAULT_HOPPER_CALLER_SCAN_BUDGET_MS,
  DEFAULT_HOPPER_STARTUP_TIMEOUT_MS,
} from "../domain/analysisResourceLimits.js";
import { DEFAULT_BRIDGE_MAX_REQUEST } from "./bridgeMaxRequestBytes.js";
import { DEFAULT_BRIDGE_MAX_REPLY } from "./bridgeMaxReplyBytes.js";
import {
  inspectGhidraCancelGrace,
  parseGhidraCancelGrace,
} from "./ghidraCancelGrace.js";
import {
  inspectGhidraCheckpointSaveWait,
  parseGhidraCheckpointSaveWait,
} from "./ghidraCheckpointSaveWait.js";
import { hopperCallerScanBudgetFromEnvironment } from "./hopperCallerScanBudget.js";
import { DEFAULT_REGEX_MATCHING_DEADLINE } from "./regexMatchingDeadline.js";
import { DEFAULT_REGEX_WORKER_HEAP_REQUEST } from "./regexWorkerHeapRequest.js";
import { DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET } from "./mcpToolsListPageBudget.js";
import type { AppConfig } from "./types.js";
/**
 * Environment native analysis admits. JEB validates its own settings during
 * optional provider composition; that setting must not block unrelated
 * CLI/MCP startup. Registration validation still checks it directly.
 */
const nativeAnalysisEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> => {
  const {
    REA_JEB_MCP_TIMEOUT_MS: _jebTimeout,
    REA_JEB_MCP_URL: _jebUrl,
    ...appEnvironment
  } = environment;
  return appEnvironment;
};

export interface NativeAnalysisConfigurationInspection {
  readonly issues: readonly ConfigurationSettingIssue[];
  readonly rejectedSettings?: ReadonlySet<string>;
  readonly unavailableProviders?: ReadonlySet<string>;
  readonly configuredHopperStartupTimeout?: Result<number, ConfigurationError>;
}

export const inspectNativeAnalysisConfiguration = (
  environment: Readonly<Record<string, string | undefined>>,
): NativeAnalysisConfigurationInspection => {
  const runtime = nativeAnalysisEnvironment(environment);
  const parsed = parseRuntimeEnvironment(runtime);
  const seeds = inspectAnalysisSettingSeeds(runtime);
  const grace = inspectGhidraCancelGrace(runtime);
  const saveWait = inspectGhidraCheckpointSaveWait(runtime);
  const unavailableProviders = new Set(
    parsed.ok ? Object.keys(parsed.value.providerFailures) : [],
  );
  if (
    grace.length > 0 ||
    (saveWait.length > 0 &&
      parsed.ok &&
      parsed.value.environment.REA_GHIDRA_CHECKPOINT_DIR !== undefined)
  )
    unavailableProviders.add("ghidra");
  if (seeds.length > 0) {
    for (const id of analysisSettingIds) {
      const entry = analysisSettingDefinition(id);
      if (
        entry.appliesAt === "next_startup" &&
        seeds.some((issue) => issue.setting === entry.environment)
      )
        unavailableProviders.add(entry.provider);
    }
  }
  const inspection: NativeAnalysisConfigurationInspection = {
    issues: [
      ...(parsed.ok
        ? Object.values(parsed.value.providerFailures).flatMap(
            (failure) => failure.settings,
          )
        : parsed.error.settings),
      ...seeds,
      ...grace,
      ...saveWait,
    ],
    ...(parsed.ok
      ? {}
      : {
          rejectedSettings: new Set(
            parsed.error.settings.map((issue) => issue.setting),
          ),
        }),
    ...(unavailableProviders.size === 0 ? {} : { unavailableProviders }),
  };
  const configuredTimeout = environment.REA_HOPPER_STARTUP_TIMEOUT_MS;
  if (configuredTimeout === undefined) return inspection;
  const admitted = launchAnalysisSetting(
    "hopper.startup_timeout_ms",
    environment,
  );
  if (parsed.ok && admitted.ok && admitted.value.value !== null)
    return {
      ...inspection,
      configuredHopperStartupTimeout: ok(admitted.value.value),
    };
  const timeout = providerStartupTimeoutSchema.safeParse(configuredTimeout);
  return {
    ...inspection,
    configuredHopperStartupTimeout: timeout.success
      ? ok(timeout.data)
      : err(
          new ConfigurationError("Invalid REA environment configuration", {
            cause: timeout.error,
            settings: timeout.error.issues.map(({ message }) => ({
              setting: "REA_HOPPER_STARTUP_TIMEOUT_MS",
              constraint: message,
            })),
          }),
        ),
  };
};

export const parseConfig = (
  environment: Readonly<Record<string, string | undefined>>,
): Result<AppConfig, ConfigurationError> => {
  const parsed = parseRuntimeEnvironment(
    nativeAnalysisEnvironment(environment),
  );
  if (!parsed.ok) return parsed;
  const { environment: env, providerFailures } = parsed.value;
  const invalidRuntimeSeeds: Partial<
    Record<AnalysisSettingId, ConfigurationError>
  > = {};
  const admitted = (id: AnalysisSettingId): number | null | undefined => {
    const result = launchAnalysisSetting(id, environment);
    if (result.ok) return result.value.value;
    invalidRuntimeSeeds[id] = result.error;
    return undefined;
  };
  const binaryNinjaStartup = admitted(
    "binary-ninja-headless.startup_timeout_ms",
  );
  const ghidraStartup = admitted("ghidra.startup_timeout_ms");
  const hopperStartup = admitted("hopper.startup_timeout_ms");
  const decompileTimeout = admitted("ghidra.decompile_timeout_seconds");
  const decompilePayload = admitted("ghidra.decompile_max_payload_mib");
  const valueFlowOperations = admitted("ghidra.value_flow_max_operations");
  const valueFlowInputs = admitted(
    "ghidra.value_flow_max_inputs_per_operation",
  );
  const valueFlowEdges = admitted("ghidra.value_flow_max_edges");
  const instructionSearchBudget = admitted(
    "ghidra.instruction_search_max_instructions",
  );
  const callerScan = admitted("hopper.caller_scan_budget_ms");
  const bridgeBytes = admitted("bridge.max_request_bytes");
  const bridgeReplyBytes = admitted("bridge.max_reply_bytes");
  const regexDeadline = admitted("regex.matching_deadline_ms");
  const regexHeap = admitted("regex.worker_heap_request_mib");
  return ok({
    ...(env.REA_MCP_TOOL_FAMILIES === undefined
      ? {}
      : { mcpToolFamilies: env.REA_MCP_TOOL_FAMILIES }),
    ...(env.REA_MCP_MAX_RESPONSE_BYTES === undefined
      ? {}
      : { mcpMaxResponseBytes: env.REA_MCP_MAX_RESPONSE_BYTES }),
    ...(env.REA_MCP_MAX_INPUT_ELEMENTS === undefined
      ? {}
      : { mcpMaxInputElements: env.REA_MCP_MAX_INPUT_ELEMENTS }),
    ...(env.REA_MCP_TOOLS_LIST_PAGE_BYTES === undefined
      ? {}
      : {
          mcpToolsListPageBudget: {
            ...DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
            bytes: env.REA_MCP_TOOLS_LIST_PAGE_BYTES,
            source: "setting",
          },
        }),
    ...(env.REA_MCP_OUTPUT_SCHEMA_PROFILE === undefined
      ? {}
      : { mcpOutputSchemaProfile: env.REA_MCP_OUTPUT_SCHEMA_PROFILE }),
    ...(env.REA_MCP_TOOL_CATALOG_PROFILE === undefined
      ? {}
      : { mcpToolCatalogProfile: env.REA_MCP_TOOL_CATALOG_PROFILE }),
    analysisProvider: env.REA_ANALYSIS_PROVIDER,
    ...(providerFailures["binary-ninja-headless"] === undefined
      ? {}
      : {
          binaryNinjaHeadlessConfigurationFailure:
            providerFailures["binary-ninja-headless"],
        }),
    ...(env.BINARY_NINJA_INSTALL_DIR === undefined
      ? {}
      : { binaryNinjaInstallDir: env.BINARY_NINJA_INSTALL_DIR }),
    ...(env.REA_BINARY_NINJA_PYTHON === undefined
      ? {}
      : { binaryNinjaPythonPath: env.REA_BINARY_NINJA_PYTHON }),
    binaryNinjaMaxReplyBytes:
      admitted("binary-ninja-headless.max_reply_bytes") ??
      DEFAULT_BINARY_NINJA_MAX_REPLY_BYTES,
    binaryNinjaStartupTimeoutMs:
      binaryNinjaStartup ?? DEFAULT_BINARY_NINJA_STARTUP_TIMEOUT_MS,
    ...(env.REA_IDA_MCP_CONFIG === undefined
      ? {}
      : { idaMcpConfigPath: env.REA_IDA_MCP_CONFIG }),
    ...(providerFailures.ida === undefined
      ? {}
      : { idaConfigurationFailure: providerFailures.ida }),
    ...(env.REA_BINARY_NINJA_MCP_CONFIG === undefined
      ? {}
      : { binaryNinjaMcpConfigPath: env.REA_BINARY_NINJA_MCP_CONFIG }),
    ...(providerFailures["binary-ninja"] === undefined
      ? {}
      : { binaryNinjaConfigurationFailure: providerFailures["binary-ninja"] }),
    ...(providerFailures.ghidra === undefined
      ? {}
      : { ghidraConfigurationFailure: providerFailures.ghidra }),
    ...(env.REA_GHIDRA_PROJECT_PATH === undefined
      ? {}
      : {
          ghidraExistingProject: {
            path: env.REA_GHIDRA_PROJECT_PATH,
            ...(env.REA_GHIDRA_PROGRAM_NAME === undefined
              ? {}
              : { programName: env.REA_GHIDRA_PROGRAM_NAME }),
          },
        }),
    ghidraInstallDir: env.GHIDRA_INSTALL_DIR,
    ...(env.REA_GHIDRA_CHECKPOINT_DIR === undefined
      ? {}
      : { ghidraCheckpointDirectory: env.REA_GHIDRA_CHECKPOINT_DIR }),
    ghidraCheckpointSaveWait: parseGhidraCheckpointSaveWait(
      environment.REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS,
    ),
    ghidraJavaHome: env.JAVA_HOME,
    ghidraStartupTimeoutMs: ghidraStartup ?? DEFAULT_GHIDRA_STARTUP_TIMEOUT_MS,
    ghidraCancelGrace: parseGhidraCancelGrace(
      environment.REA_GHIDRA_CANCEL_GRACE_MS,
    ),
    ...(decompilePayload === undefined || decompilePayload === null
      ? {}
      : { ghidraDecompileMaxPayloadMiB: decompilePayload }),
    ...(valueFlowOperations === undefined || valueFlowOperations === null
      ? {}
      : { ghidraValueFlowMaxOperations: valueFlowOperations }),
    ...(valueFlowInputs === undefined || valueFlowInputs === null
      ? {}
      : { ghidraValueFlowMaxInputsPerOperation: valueFlowInputs }),
    ...(valueFlowEdges === undefined || valueFlowEdges === null
      ? {}
      : { ghidraValueFlowMaxEdges: valueFlowEdges }),
    ...(instructionSearchBudget === undefined ||
    instructionSearchBudget === null
      ? {}
      : { ghidraInstructionSearchMaxInstructions: instructionSearchBudget }),
    ...(decompileTimeout === undefined || decompileTimeout === null
      ? {}
      : { ghidraDecompileTimeoutSeconds: decompileTimeout }),
    ...(env.REA_GHIDRA_LANGUAGE_ID === undefined
      ? {}
      : {
          ghidraLanguageOverride: {
            languageId: env.REA_GHIDRA_LANGUAGE_ID,
            ...(env.REA_GHIDRA_COMPILER_SPEC_ID === undefined
              ? {}
              : { compilerSpecId: env.REA_GHIDRA_COMPILER_SPEC_ID }),
          },
        }),
    ...(env.REA_GHIDRA_SEED_FILE === undefined
      ? {}
      : { ghidraSeedFile: env.REA_GHIDRA_SEED_FILE }),
    ...(env.REA_GHIDRA_DIAGNOSTICS_DIR === undefined
      ? {}
      : { ghidraDiagnosticsDir: env.REA_GHIDRA_DIAGNOSTICS_DIR }),
    ...(env.REA_GHIDRA_DISABLED_ANALYZERS === undefined
      ? {}
      : { ghidraDisabledAnalyzers: env.REA_GHIDRA_DISABLED_ANALYZERS }),
    ...(env.REA_GHIDRA_ANALYZER_OPTIONS === undefined
      ? {}
      : { ghidraAnalyzerOptions: env.REA_GHIDRA_ANALYZER_OPTIONS }),
    ...(env.REA_GHIDRA_NATIVEAOT_JAR === undefined
      ? {}
      : { ghidraNativeAotJar: env.REA_GHIDRA_NATIVEAOT_JAR }),
    ilspyCmdPath: env.REA_ILSPY_CMD_PATH,
    hopperLauncherPath: env.HOPPER_LAUNCHER_PATH,
    hopperStartupTimeoutMs: hopperStartup ?? DEFAULT_HOPPER_STARTUP_TIMEOUT_MS,
    hopperStartupTimeoutSource:
      environment.REA_HOPPER_STARTUP_TIMEOUT_MS === undefined ||
      hopperStartup === undefined
        ? "default"
        : "setting",
    hopperCallerScanBudget: hopperCallerScanBudgetFromEnvironment(
      callerScan === undefined ||
        environment.REA_HOPPER_CALLER_SCAN_BUDGET_MS === undefined
        ? undefined
        : environment.REA_HOPPER_CALLER_SCAN_BUDGET_MS,
      callerScan ?? DEFAULT_HOPPER_CALLER_SCAN_BUDGET_MS,
    ),
    hopperTargetPath: env.HOPPER_TARGET_PATH,
    hopperTargetKind: env.HOPPER_TARGET_KIND,
    hopperLoaderArgs: env.loaderArgs,
    logLevel: env.REA_LOG_LEVEL,
    referenceSourcePolicy: {
      secretPatterns: env.referenceSecretPatterns,
    },
    bridgeMaxRequestBytes:
      bridgeBytes === undefined ||
      bridgeBytes === null ||
      environment.REA_BRIDGE_MAX_REQUEST_BYTES === undefined
        ? DEFAULT_BRIDGE_MAX_REQUEST
        : {
            maximumBytes: bridgeBytes,
            source: "setting",
          },
    bridgeMaxReplyBytes:
      bridgeReplyBytes === undefined ||
      bridgeReplyBytes === null ||
      environment.REA_BRIDGE_MAX_REPLY_BYTES === undefined
        ? DEFAULT_BRIDGE_MAX_REPLY
        : {
            maximumBytes: bridgeReplyBytes,
            source: "setting",
          },
    regexMatchingDeadline:
      regexDeadline === undefined ||
      regexDeadline === null ||
      environment.REA_REGEX_MATCHING_DEADLINE_MS === undefined
        ? DEFAULT_REGEX_MATCHING_DEADLINE
        : {
            deadlineMs: regexDeadline,
            source: "setting",
          },
    regexWorkerHeapRequest:
      regexHeap === undefined ||
      regexHeap === null ||
      environment.REA_REGEX_WORKER_HEAP_REQUEST_MIB === undefined
        ? DEFAULT_REGEX_WORKER_HEAP_REQUEST
        : {
            heapMiB: regexHeap,
            source: "setting",
          },
    invalidRuntimeSeeds,
  });
};
