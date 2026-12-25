import { isDeepStrictEqual } from "node:util";
import type {
  CallToolResult,
  ServerContext,
} from "@modelcontextprotocol/server";
import type { Logger } from "pino";

import { completedOperationEvidence } from "../application/binary/SessionEvidenceReuse.js";
import { executeWithNativeSymbolSelection } from "../application/NativeSymbolSelection.js";
import type { EvidenceLookup } from "../application/EvidenceInputResolver.js";
import type { EvidenceWriter } from "../application/investigation/InvestigationRecordPort.js";
import {
  retainedSummaryDelivery,
  withoutDeliveryDetail,
} from "./retainedSummaryDelivery.js";
import type {
  AnalysisOperation,
  AnalysisOperationPort,
} from "../ports/AnalysisProvider.js";
import type { ToolContract } from "../contracts/toolContractTypes.js";
import { primaryAnalysisError } from "../domain/analysisErrorBase.js";
import type { AnalysisErrorProjection } from "../domain/analysisErrorProjection.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import type { Evidence } from "../domain/evidence.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ok } from "../domain/result.js";
import type { RecoveryAdmission } from "../application/investigation/InvestigationRetention.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { ownedJsonObjectSchema, type JsonValue } from "../domain/jsonValue.js";
import { isRecord } from "../kernel/isRecord.js";
import type { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import { mcpProgressReporter } from "./mcpProgress.js";
import { logToolExecution } from "./toolLogging.js";
import type { WithAdmittedAnalysis } from "./analysisAdmission.js";
import { recordEvidenceSources } from "../application/investigation/recordEvidenceSources.js";
import { createOperationProgress } from "./operationProgress.js";

import { currentMcpToolRequest } from "./McpToolRequest.js";

export type ProviderOperation = Exclude<AnalysisOperation, "health">;

export interface ProviderOperationOptions {
  readonly activeTarget: (() => BinaryTarget | undefined) | undefined;
  readonly admitRecovery?: RecoveryAdmission | undefined;
  readonly analysisForAdmission?:
    | ((analysis: AnalysisOperationPort) => AnalysisOperationPort)
    | undefined;
  readonly parametersForExecution?:
    | ((
        operation: ProviderOperation,
        parameters: Readonly<Record<string, JsonValue>>,
      ) => Readonly<Record<string, JsonValue>>)
    | undefined;
}

export interface ProviderOperationDependencies {
  readonly logger: Logger;
  readonly recordEvidence: EvidenceWriter["recordEvidence"] | undefined;
  readonly evidenceById: EvidenceLookup | undefined;
  readonly withAdmittedAnalysis: WithAdmittedAnalysis;
}

const isDirectoryInventoryEvidence = (observation: unknown): boolean =>
  isRecord(observation) &&
  observation.operation === "inventory_artifact" &&
  isRecord(observation.normalized_result) &&
  isRecord(observation.normalized_result.manifest) &&
  observation.normalized_result.manifest.root_format === "directory";

const projectRetainedArtifactInventory = (
  projected: AnalysisErrorProjection,
  inventory: Evidence | undefined,
): AnalysisErrorProjection => {
  const details = projected.details;
  const diagnostics = details?.diagnostics;
  if (inventory?.operation !== "inventory_artifact" || !isRecord(diagnostics))
    return projected;
  const execution = diagnostics.partial_observation;
  if (!isRecord(execution) || !isRecord(execution.result)) return projected;
  const { result, sourceEvidence } = execution;
  if (!Array.isArray(result.substeps) || !Array.isArray(sourceEvidence))
    return projected;

  const reference = {
    kind: "retained-evidence",
    evidence_id: inventory.evidence_id,
  };
  const inventoryWithoutCallerPath = { ...inventory };
  delete inventoryWithoutCallerPath.caller_input_path;
  const replaceDuplicate = (evidence: JsonValue): JsonValue => {
    if (!isRecord(evidence) || evidence.evidence_id !== inventory.evidence_id)
      return evidence;
    const expected =
      evidence.caller_input_path === undefined
        ? inventoryWithoutCallerPath
        : inventory;
    return isDeepStrictEqual(evidence, expected) ? reference : evidence;
  };

  return {
    ...projected,
    details: {
      ...details,
      diagnostics: {
        ...diagnostics,
        partial_observation: {
          ...execution,
          sourceEvidence: sourceEvidence.map(replaceDuplicate),
          result: {
            ...result,
            substeps: result.substeps.map((step) =>
              isRecord(step) && step.evidence !== undefined
                ? { ...step, evidence: replaceDuplicate(step.evidence) }
                : step,
            ),
          },
        },
      },
    },
  };
};

export const createProviderOperationToolHandler =
  (
    server: EvidenceMcpServer,
    operation: ProviderOperation,
    options: ProviderOperationOptions,
    dependencies: ProviderOperationDependencies,
  ) =>
  (contract: ToolContract) => {
    const delivery =
      contract.retainedSummary === undefined
        ? undefined
        : retainedSummaryDelivery(contract.name, dependencies);
    return async (
      input: unknown,
      context: ServerContext,
    ): Promise<CallToolResult> => {
      const resolved = ownedJsonObjectSchema.parse(input);
      const parameters =
        currentMcpToolRequest()?.callerParameters(
          contract.name,
          input,
          resolved,
        ) ?? resolved;
      const ready = delivery?.preflight(resolved) ?? ok(null);
      if (!ready.ok) return server.delivery.toCallToolResult(ready, contract);
      const admitted = await dependencies.withAdmittedAnalysis(
        contract.name,
        context.mcpReq.signal,
        async (admittedAnalysis) => {
          const analysis =
            options.analysisForAdmission?.(admittedAnalysis) ??
            admittedAnalysis;
          const progress = createOperationProgress(
            mcpProgressReporter(context),
            contract.name,
          );
          await progress.start(context.mcpReq.signal);
          const providerParameters =
            contract.retainedSummary === undefined
              ? parameters
              : withoutDeliveryDetail(parameters);
          const executionParameters =
            options.parametersForExecution?.(operation, providerParameters) ??
            providerParameters;
          const executionOptions = {
            signal: context.mcpReq.signal,
            progress,
            snapshotContext: "session-target" as const,
            isOperationAdvertised: (advertised: AnalysisOperation) =>
              server.advertisesTool(advertised),
          };
          const execution = await logToolExecution(
            dependencies.logger,
            contract.name,
            () =>
              executeWithNativeSymbolSelection(
                analysis,
                operation,
                executionParameters,
                (parameters) =>
                  analysis.execute(operation, parameters, executionOptions),
                {
                  signal: context.mcpReq.signal,
                  snapshotContext: executionOptions.snapshotContext,
                },
              ),
          );
          if (!execution.ok) {
            const { error } = execution;
            const primary = primaryAnalysisError(error);
            const pathInspection =
              operation === "inspect_artifact" &&
              typeof parameters.path === "string";
            const completedFileInventory =
              pathInspection &&
              error instanceof ProviderAdapterError &&
              error.operation === "close_binary";
            const completedDirectoryInventory =
              pathInspection &&
              (primary.carriesCleanup ||
                (primary instanceof ArtifactOperationError &&
                  primary.reason === "cancelled")) &&
              isDirectoryInventoryEvidence(error.partialObservation);
            const retainPartialInventory =
              completedFileInventory ||
              completedDirectoryInventory ||
              (operation === "inspect_artifact" &&
                primary instanceof ArtifactOperationError &&
                primary.readerLimit?.parameter ===
                  "artifact_limits.android_super_image.record_count");
            return progress.complete(
              await (retainPartialInventory
                ? server.delivery.toPartialErrorToolResult(
                    error,
                    contract.returnsTargetContent,
                    dependencies.recordEvidence,
                    completedFileInventory
                      ? (projected, evidenceId) =>
                          projectRetainedArtifactInventory(
                            projected,
                            dependencies.evidenceById?.(evidenceId),
                          )
                      : undefined,
                  )
                : server.delivery.toCallToolResult(execution, contract)),
            );
          }
          const sourceEvidence = execution.value.sourceEvidence ?? [];
          const sourceRecorded = recordEvidenceSources(
            dependencies.recordEvidence,
            sourceEvidence,
          );
          if (!sourceRecorded.ok)
            return progress.complete(
              await server.delivery.toCallToolResult(sourceRecorded, contract),
            );
          const evidenceParameters =
            contract.retainedSummary?.evidenceParameters === "omit-detail"
              ? providerParameters
              : parameters;
          const evidence = completedOperationEvidence(
            operation,
            evidenceParameters,
            execution.value,
            {
              target: options.activeTarget?.() ?? null,
              admitRecovery: options.admitRecovery,
              evidenceById: dependencies.evidenceById,
            },
          );
          if (!evidence.ok)
            return progress.complete(
              await server.delivery.toCallToolResult(evidence, contract),
            );
          const projected =
            (await delivery?.projectEvidence(
              resolved,
              evidence.value,
              context.mcpReq.signal,
            )) ?? ok(evidence.value);
          if (!projected.ok)
            return progress.complete(
              await server.delivery.toPartialErrorToolResult(
                projected.error,
                contract.returnsTargetContent,
                dependencies.recordEvidence,
              ),
            );
          const recorded = dependencies.recordEvidence?.(projected.value);
          return progress.complete(
            await server.delivery.toSummarizableEvidenceToolResult(
              projected.value,
              contract,
              recorded,
              undefined,
              dependencies.recordEvidence,
            ),
          );
        },
      );
      return admitted.ok
        ? admitted.value
        : server.delivery.toCallToolResult(admitted, contract);
    };
  };
