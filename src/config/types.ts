import type { GhidraProjectSelection } from "./ghidraExistingProject.js";
import type { McpToolFamilies } from "./mcpToolFamilies.js";
import type { LogLevel } from "./processStart.js";
import type { ReferenceSourcePolicy } from "../domain/referenceSourcePolicy.js";
import type { AnalysisProviderSelector } from "../domain/providerSelection.js";

import type { GhidraLanguageOverride } from "./ghidraLanguageOverride.js";
import type { GhidraAnalyzerOption } from "./ghidraAnalyzerOptions.js";
import type { McpToolCatalogProfile } from "./mcpToolCatalogProfile.js";
import type { McpToolsListPageBudget } from "./mcpToolsListPageBudget.js";
import type { BridgeMaxRequestBytes } from "./bridgeMaxRequestBytes.js";
import type { BridgeMaxReplyBytes } from "./bridgeMaxReplyBytes.js";
import type { GhidraCancelGrace } from "./ghidraCancelGrace.js";
import type { GhidraCheckpointSaveWait } from "./ghidraCheckpointSaveWait.js";
import type { Result } from "../domain/result.js";
import type { RegexMatchingDeadline } from "./regexMatchingDeadline.js";
import type { RegexWorkerHeapRequest } from "./regexWorkerHeapRequest.js";
import type { HopperCallerScanBudget } from "./hopperCallerScanBudget.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import type { AnalysisSettingId } from "../domain/analysisSettings.js";
import type { McpOutputSchemaProfile } from "../contracts/mcpSchemaPresentation.js";

export interface AppConfig {
  readonly mcpToolFamilies?: readonly McpToolFamilies[number][];
  readonly mcpMaxResponseBytes?: number;
  readonly mcpMaxInputElements?: number;
  readonly mcpToolsListPageBudget?: McpToolsListPageBudget;
  readonly mcpOutputSchemaProfile?: McpOutputSchemaProfile;
  readonly mcpToolCatalogProfile?: McpToolCatalogProfile;
  readonly analysisProvider: AnalysisProviderSelector;
  readonly idaMcpConfigPath?: string;
  readonly binaryNinjaHeadlessConfigurationFailure?: ConfigurationError;
  readonly binaryNinjaInstallDir?: string;
  readonly binaryNinjaPythonPath?: string;
  readonly binaryNinjaStartupTimeoutMs: number;
  readonly binaryNinjaMaxReplyBytes: number;
  readonly idaConfigurationFailure?: ConfigurationError;
  readonly binaryNinjaMcpConfigPath?: string;
  readonly binaryNinjaConfigurationFailure?: ConfigurationError;
  readonly ghidraConfigurationFailure?: ConfigurationError;
  readonly ghidraInstallDir: string | undefined;
  readonly ghidraJavaHome: string | undefined;
  readonly ghidraStartupTimeoutMs: number;
  readonly ghidraCancelGrace?: Result<GhidraCancelGrace, ConfigurationError>;
  readonly ghidraDecompileTimeoutSeconds?: number | undefined;
  readonly ghidraDecompileMaxPayloadMiB?: number | undefined;
  readonly ghidraValueFlowMaxOperations?: number;
  readonly ghidraValueFlowMaxInputsPerOperation?: number;
  readonly ghidraValueFlowMaxEdges?: number;
  readonly ghidraInstructionSearchMaxInstructions?: number;
  readonly ghidraLanguageOverride?: GhidraLanguageOverride;
  readonly ghidraDisabledAnalyzers?: readonly string[];
  readonly ghidraAnalyzerOptions?: readonly GhidraAnalyzerOption[];
  readonly ghidraSeedFile?: string;
  readonly ghidraDiagnosticsDir?: string;
  readonly ghidraExistingProject?: GhidraProjectSelection;
  readonly ghidraCheckpointDirectory?: string;
  readonly ghidraCheckpointSaveWait?: Result<
    GhidraCheckpointSaveWait,
    ConfigurationError
  >;
  readonly ghidraNativeAotJar?: string;
  readonly ilspyCmdPath: string | undefined;
  readonly hopperLauncherPath: string | undefined;
  readonly hopperStartupTimeoutMs: number;
  readonly hopperStartupTimeoutSource: "default" | "setting" | "runtime";
  readonly hopperCallerScanBudget: HopperCallerScanBudget;
  readonly hopperTargetPath: string | undefined;
  readonly hopperTargetKind: "executable" | "database";
  readonly hopperLoaderArgs: readonly string[];
  readonly logLevel: LogLevel;
  readonly referenceSourcePolicy: ReferenceSourcePolicy;
  readonly bridgeMaxRequestBytes: BridgeMaxRequestBytes;
  readonly bridgeMaxReplyBytes: BridgeMaxReplyBytes;
  readonly regexMatchingDeadline: RegexMatchingDeadline;
  readonly regexWorkerHeapRequest: RegexWorkerHeapRequest;
  readonly invalidRuntimeSeeds?: Readonly<
    Partial<Record<AnalysisSettingId, ConfigurationError>>
  >;
}
