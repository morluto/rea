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
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import { ok } from "../domain/result.js";
import type { RecoveryAdmission } from "../application/investigation/InvestigationRetention.js";
import { withEvidenceCallerInputPath } from "../domain/evidence.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { ownedJsonObjectSchema, type JsonValue } from "../domain/jsonValue.js";
import type { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import { mcpProgressReporter } from "./mcpProgress.js";
import { logToolExecution } from "./toolLogging.js";
import type { WithAdmittedAnalysis } from "./analysisAdmission.js";
import { recordEvidenceSources } from "../application/investigation/recordEvidenceSources.js";
import { createOperationProgress } from "./operationProgress.js";

import { currentMcpToolRequest } from "./McpToolRequest.js";

/** A provider operation a tool contract names. */
export type ProviderOperation = Exclude<AnalysisOperation, "health">;

/**
 * How one family's provider operations run: the target their observations
 * are about when the provider names none, the recovery admission a completed
 * analysis passes, and the family's own routing of the admitted analysis and
 * of execution parameters.
 */
export interface ProviderOperationOptions {
  readonly activeTarget: (() => BinaryTarget | undefined) | undefined;
  readonly admitRecovery?: RecoveryAdmission | undefined;
  readonly analysisForAdmission?:
    | ((analysis: AnalysisOperationPort) => AnalysisOperationPort)
    | undefined;
  readonly callerInputPath?: (
    operation: ProviderOperation,
    parameters: Readonly<Record<string, JsonValue>>,
  ) => string | undefined;
  readonly parametersForExecution?:
    | ((
        operation: ProviderOperation,
        parameters: Readonly<Record<string, JsonValue>>,
      ) => Readonly<Record<string, JsonValue>>)
    | undefined;
}

/** The shared logging, recording and admission a provider operation runs under. */
export interface ProviderOperationDependencies {
  readonly logger: Logger;
  readonly recordEvidence: EvidenceWriter["recordEvidence"] | undefined;
  readonly evidenceById: EvidenceLookup | undefined;
  readonly withAdmittedAnalysis: WithAdmittedAnalysis;
}

/**
 * Run one provider operation on the analysis admission grants and deliver its
 * observation as atomic Evidence: the session's reusable record when it
 * already holds the same observation, else a new record admitted against the
 * completed analysis. A `detail: "summary"` request is refused before analysis
 * when nothing retains the complete Evidence, and never reaches the provider
 * of a contract that declares a retained summary.
 */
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
          await progress.start();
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
            // A direct tool call reads the session's own target, so a
            // single-Program provider can replay it without a document.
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
            const primary = primaryAnalysisError(execution.error);
            // A verified Android super slot can exceed the MCP frame size.
            const retainPartialInventory =
              operation === "inspect_artifact" &&
              primary instanceof ArtifactOperationError &&
              primary.readerLimit?.parameter ===
                "artifact_limits.android_super_image.record_count";
            return progress.complete(
              retainPartialInventory
                ? server.delivery.toPartialErrorToolResult(
                    execution.error,
                    contract.returnsTargetContent,
                    dependencies.recordEvidence,
                  )
                : server.delivery.toCallToolResult(execution, contract),
            );
          }
          const sourceEvidence = execution.value.sourceEvidence ?? [];
          const sourceRecorded = recordEvidenceSources(
            dependencies.recordEvidence,
            sourceEvidence,
          );
          if (!sourceRecorded.ok)
            return progress.complete(
              server.delivery.toCallToolResult(sourceRecorded, contract),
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
              server.delivery.toCallToolResult(evidence, contract),
            );
          const selectedPath = options.callerInputPath?.(operation, parameters);
          const observed =
            selectedPath === undefined
              ? evidence.value
              : withEvidenceCallerInputPath(evidence.value, selectedPath);
          const projected =
            delivery?.projectEvidence(resolved, observed) ?? ok(observed);
          if (!projected.ok)
            return progress.complete(
              server.delivery.toCallToolResult(projected, contract),
            );
          const recorded = dependencies.recordEvidence?.(projected.value);
          return progress.complete(
            server.delivery.toEvidenceToolResult(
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
