import { defaultsToRetainedSummary } from "../domain/analysisView/retainedViewOperations.js";
import type {
  CallToolResult,
  ServerContext,
} from "@modelcontextprotocol/server";
import type { Logger } from "pino";
import type { z } from "zod";

import type { ProgressReporter } from "../ports/ProgressReporter.js";
import { mcpProgressReporter } from "./mcpProgress.js";
import type {
  AnalysisOperationPort,
  ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import {
  projectRetainedAnalysis,
  summarizeRetainedAnalysis,
} from "../application/analysisView/AnalysisViewService.js";
import {
  requireAnalysisViewRetention,
  type AnalysisViewRetention,
} from "../application/analysisView/AnalysisViewRetention.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import type { EvidenceWriter } from "../application/investigation/InvestigationRecordPort.js";
import type { ToolContract } from "../contracts/toolContractTypes.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { Evidence } from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { isRecord } from "../kernel/isRecord.js";
import { ok, type Result } from "../domain/result.js";
import { parseAnalysisInput } from "../application/AnalysisInput.js";
import type { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import type { ToolResultEncoding } from "./toolResultEncoding.js";
import type { OverflowRecovery } from "./ToolResultDelivery.js";
import { logToolExecution } from "./toolLogging.js";
import { currentMcpToolRequest } from "./McpToolRequest.js";
import type { WithAdmittedAnalysis } from "./analysisAdmission.js";
import { runAdmittedToolOperation } from "./admittedToolOperation.js";
import { sessionRefusalError } from "../application/binary/sessionAdmission.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import type { SessionWorkflowRequest } from "../application/SessionWorkflowEvidence.js";
import type { InvestigationWorkflowExecution } from "../application/investigation/InvestigationWorkflows.js";
import { withAdmittedAnalysis as sessionAdmission } from "./analysisAdmission.js";
import { deliverInvestigationWorkflow } from "./deliverInvestigationWorkflow.js";
import { runDerivedOperation } from "./runDerivedOperation.js";
import { createOperationProgress } from "./operationProgress.js";
import {
  deliverApplicationExecution,
  type ApplicationExecutionRecords,
} from "./deliverApplicationExecution.js";

export interface ContractToolService<TOperation extends string> {
  execute(
    operation: TOperation,
    input: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>>;
}

export const deliverEvidenceResult = (
  server: EvidenceMcpServer,
  result: Result<Evidence, AnalysisError>,
  contract: ToolContract,
  recordEvidence?: EvidenceWriter["recordEvidence"],
  viewSource?: JsonValue | (() => JsonValue | undefined),
): CallToolResult => {
  if (!result.ok)
    return server.delivery.toPartialErrorToolResult(
      result.error,
      contract.returnsTargetContent,
      recordEvidence,
    );
  const recorded = recordEvidence?.(result.value);
  return server.delivery.toEvidenceToolResult(
    result.value,
    contract,
    recorded,
    viewSource,
    recordEvidence,
  );
};

export type RetainedSummaryOperation<Input> =
  | {
      readonly admission: "sdk";
      readonly summary: (
        input: Omit<Input, "detail" | "view">,
        options: ExecutionOptions,
      ) => Promise<Result<Evidence, AnalysisError>>;
    }
  | {
      readonly admission: "application";
      readonly summary: (
        input: unknown,
        options: ExecutionOptions,
      ) => Promise<Result<Evidence, AnalysisError>>;
    };

export const createRetainedSummaryToolHandler = <
  Name extends string,
  InputSchema extends z.ZodType<
    Readonly<Record<string, unknown>> & {
      readonly detail?: "complete" | "summary" | undefined;
      readonly view?: AnalysisViewRequest;
    }
  >,
>(
  server: EvidenceMcpServer,
  contract: ToolContract<Name, InputSchema>,
  operation: RetainedSummaryOperation<z.output<InputSchema>>,
  logger: Logger,
  retention: AnalysisViewRetention,
  withAdmittedAnalysis?: WithAdmittedAnalysis,
) => {
  return createEvidenceToolHandler(
    server,
    async (rawInput, options) => {
      if (operation.admission === "sdk") {
        const { detail, view, ...input } = rawInput as z.output<InputSchema>;
        if (detail === "summary") {
          const ready = requireAnalysisViewRetention(contract.name, retention);
          if (!ready.ok) return ready;
        }
        const inspected = await operation.summary(input, options);
        return detail === "summary" && inspected.ok
          ? projectRetainedAnalysis(
              inspected.value,
              retention,
              view ?? { kind: "summary" },
            )
          : inspected;
      }
      const parsed = parseAnalysisInput(
        contract.name,
        rawInput,
        contract.inputSchema,
      );
      if (!parsed.ok) return parsed;
      const { detail, view } = parsed.value;
      if (detail === "summary") {
        const ready = requireAnalysisViewRetention(contract.name, retention);
        if (!ready.ok) return ready;
      }
      const inspected = await operation.summary(
        isRecord(rawInput)
          ? Object.fromEntries(
              Object.entries(rawInput).filter(
                ([field]) => field !== "detail" && field !== "view",
              ),
            )
          : rawInput,
        options,
      );
      return detail === "summary" && inspected.ok
        ? projectRetainedAnalysis(
            inspected.value,
            retention,
            view ?? { kind: "summary" },
          )
        : inspected;
    },
    logger,
    retention.recordEvidence,
    withAdmittedAnalysis,
  )(contract);
};

export const createEvidenceToolHandler =
  (
    server: EvidenceMcpServer,
    operation: (
      input: unknown,
      options: ExecutionOptions,
    ) => Promise<Result<Evidence, AnalysisError>>,
    logger: Logger,
    recordEvidence?: EvidenceWriter["recordEvidence"],
    withAdmittedAnalysis?: WithAdmittedAnalysis,
    viewSource?: (input: unknown) => JsonValue | undefined,
    retainResult?: (input: unknown) => boolean,
  ) =>
  <TOperation extends string>(contract: ToolContract<TOperation>) =>
  (input: unknown, context: ServerContext) =>
    runAdmittedToolOperation(
      server,
      withAdmittedAnalysis,
      contract.name,
      context.mcpReq.signal,
      async () => {
        const result = await logToolExecution(logger, contract.name, () =>
          operation(input, {
            signal: context.mcpReq.signal,
            progress: mcpProgressReporter(context),
          }),
        );
        return deliverEvidenceResult(
          server,
          result,
          contract,
          result.ok && retainResult?.(input) === false
            ? undefined
            : recordEvidence,
          viewSource === undefined ? undefined : () => viewSource(input),
        );
      },
    );

export interface ValueToolRequest {
  readonly signal: AbortSignal;
  readonly progress: ProgressReporter;
  readonly context: ServerContext;
}

export type ValueAlternatives = (
  failure: Extract<ToolResultEncoding, { readonly ok: false }>,
  budgetBytes: number,
) => Iterable<JsonValue>;

export class DeclaredValue {
  constructor(
    readonly value: JsonValue,
    readonly declared: {
      readonly overflow?: OverflowRecovery;
      readonly alternatives?: ValueAlternatives;
    },
  ) {}
}

export class ForwardedValue {
  constructor(
    readonly value: JsonValue,
    readonly content: readonly Readonly<Record<string, JsonValue>>[],
  ) {}
}

export class DetailedFailure {
  constructor(
    readonly error: AnalysisError,
    readonly details: Readonly<Record<string, JsonValue>>,
  ) {}
}

export type ValueOutcome = Result<
  JsonValue | DeclaredValue | ForwardedValue,
  AnalysisError | DetailedFailure
>;

export const createValueToolHandler =
  (
    server: EvidenceMcpServer,
    operation: (
      input: unknown,
      request: ValueToolRequest & {
        readonly analysis?: AnalysisOperationPort;
      },
    ) => Promise<ValueOutcome>,
    logger: Logger,
    withAdmittedAnalysis?: WithAdmittedAnalysis,
    recordEvidence?: EvidenceWriter["recordEvidence"],
  ) =>
  (contract: ToolContract) =>
  async (input: unknown, context: ServerContext): Promise<CallToolResult> =>
    runAdmittedToolOperation(
      server,
      withAdmittedAnalysis,
      contract.name,
      context.mcpReq.signal,
      async (analysis) => {
        const result = await logToolExecution(logger, contract.name, () =>
          operation(input, {
            signal: context.mcpReq.signal,
            progress: mcpProgressReporter(context),
            context,
            ...(analysis === undefined ? {} : { analysis }),
          }),
        );
        if (!result.ok)
          return result.error instanceof DetailedFailure
            ? server.delivery.toDetailedErrorToolResult(
                result.error.error,
                result.error.details,
                contract.returnsTargetContent,
              )
            : server.delivery.toPartialErrorToolResult(
                result.error,
                contract.returnsTargetContent,
                recordEvidence,
              );
        const { value } = result;
        return value instanceof DeclaredValue
          ? server.delivery.toCallToolResult(
              ok(value.value),
              contract,
              value.declared,
            )
          : value instanceof ForwardedValue
            ? server.delivery.toForwardedToolResult(
                ok(value.value),
                contract,
                value.content,
              )
            : server.delivery.toCallToolResult(ok(value), contract);
      },
    );

export interface DerivedSources {
  readonly evidenceForAnalysis: BinarySessionPort["evidenceForAnalysis"];
  readonly signal: AbortSignal;
}

export type DerivedAcquisition = (
  input: unknown,
  sources: DerivedSources,
) => Promise<
  Result<
    () => Result<InvestigationWorkflowExecution, AnalysisError>,
    AnalysisError
  >
>;

export const createDerivedToolHandler =
  (
    server: EvidenceMcpServer,
    session: BinarySessionPort,
    acquire: DerivedAcquisition,
    logger: Logger,
    view?: ApplicationWorkflow["view"],
  ) =>
  (contract: ToolContract) => {
    const admission = sessionAdmission({ kind: "session", session });
    const evidenceForAnalysis = session.evidenceForAnalysis.bind(session);
    return async (
      input: unknown,
      context: ServerContext,
    ): Promise<CallToolResult> =>
      runAdmittedToolOperation(
        server,
        admission,
        contract.name,
        context.mcpReq.signal,
        async () => {
          const outcome = await logToolExecution(
            logger,
            contract.name,
            async () => {
              const acquired = await acquire(input, {
                evidenceForAnalysis,
                signal: context.mcpReq.signal,
              });
              if (!acquired.ok)
                return { ...acquired, stage: "acquire" as const };
              const derive = acquired.value;
              const derived = await runDerivedOperation(
                context,
                contract.name,
                () => {
                  const result = derive();
                  if (!result.ok) throw result.error;
                  return result.value;
                },
                (value) => value,
              );
              return { ...derived, stage: "derive" as const };
            },
          );
          return outcome.stage === "acquire"
            ? server.delivery.toCallToolResult(outcome, contract)
            : deliverInvestigationWorkflow(
                server,
                session,
                contract,
                outcome,
                view?.(input),
                context.mcpReq.signal,
              );
        },
      );
  };

export interface ApplicationWorkflowRequest {
  readonly signal: AbortSignal;
  readonly progress: ProgressReporter;
}

export interface ApplicationWorkflow {
  readonly workflow: (
    input: unknown,
    request: ApplicationWorkflowRequest,
  ) => Promise<Result<InvestigationWorkflowExecution, AnalysisError>>;
  readonly view?:
    | ((input: unknown) => AnalysisViewRequest | undefined)
    | undefined;
}

export const createApplicationToolHandler =
  (
    server: EvidenceMcpServer,
    { workflow, view }: ApplicationWorkflow,
    logger: Logger,
    records: ApplicationExecutionRecords,
    withAdmittedAnalysis?: WithAdmittedAnalysis,
  ) =>
  (contract: ToolContract) =>
  async (input: unknown, context: ServerContext): Promise<CallToolResult> =>
    runAdmittedToolOperation(
      server,
      withAdmittedAnalysis,
      contract.name,
      context.mcpReq.signal,
      async () => {
        const selected = view?.(input);
        if (selected !== undefined) {
          const retention = requireAnalysisViewRetention(contract.name, {
            recordEvidence: records.recordEvidence,
            evidenceById: records.evidenceById,
          });
          if (!retention.ok)
            return server.delivery.toCallToolResult(retention, contract);
        }
        const result = await logToolExecution(logger, contract.name, () =>
          workflow(input, {
            signal: context.mcpReq.signal,
            progress: mcpProgressReporter(context),
          }),
        );
        if (!result.ok)
          return server.delivery.toPartialErrorToolResult(
            result.error,
            contract.returnsTargetContent,
            records.recordEvidence,
          );
        return deliverApplicationExecution(
          server.delivery,
          records,
          contract,
          result.value,
          selected,
          context.mcpReq.signal,
        );
      },
    );

export interface AnalysisWorkflowOutcome {
  readonly evidence: Evidence;
  readonly recorded?: Result<unknown, AnalysisError>;
}

export type AnalysisWorkflow = (
  input: unknown,
  analysis: AnalysisOperationPort,
  request: SessionWorkflowRequest,
) => Promise<Result<AnalysisWorkflowOutcome, AnalysisError>>;

export interface AnalysisWorkflowOptions {
  readonly detail?: "delivery" | undefined;
  readonly completionProgress?: "workflow" | undefined;
}

export const createAnalysisToolHandler =
  (
    server: EvidenceMcpServer,
    analyze: AnalysisWorkflow,
    logger: Logger,
    retention: AnalysisViewRetention,
    withAdmittedAnalysis: WithAdmittedAnalysis,
    options: AnalysisWorkflowOptions,
  ) =>
  (contract: ToolContract) =>
  async (
    rawInput: unknown,
    context: ServerContext,
  ): Promise<CallToolResult> => {
    const selected =
      options.detail === "delivery"
        ? deliveryDetail(rawInput)
        : { detail: undefined, input: rawInput };
    const { input } = selected;
    const defaultSummary =
      options.detail === "delivery" &&
      defaultsToRetainedSummary(contract.name, input, selected.detail);
    const detail = defaultSummary ? "summary" : selected.detail;
    if (detail === "summary") {
      const ready = requireAnalysisViewRetention(contract.name, retention);
      if (!ready.ok) return server.delivery.toCallToolResult(ready, contract);
    }
    const { signal } = context.mcpReq;
    const admitted = await withAdmittedAnalysis(
      contract.name,
      signal,
      async (analysis) => {
        const refusal = server.toolAdmission?.(contract.name);
        if (refusal !== undefined)
          return server.delivery.toErrorToolResult(
            sessionRefusalError(contract.name, refusal),
            contract.returnsTargetContent,
          );
        const progress = createOperationProgress(
          mcpProgressReporter(context),
          contract.name,
          options.completionProgress,
        );
        await progress.start();
        const request = currentMcpToolRequest();
        const analyzed = await logToolExecution(logger, contract.name, () =>
          analyze(input, analysis, {
            signal,
            progress,
            callerParameters: (parameters) =>
              request?.callerParameters(contract.name, rawInput, parameters) ??
              parameters,
          }),
        );
        if (defaultSummary && analyzed.ok) {
          const summary = summarizeRetainedAnalysis(
            analyzed.value.evidence,
            retention,
          );
          const response = summary.ok
            ? server.delivery.toDefaultSummaryToolResult(
                analyzed.value.evidence,
                summary.value,
                contract,
                retention.recordEvidence,
              )
            : deliverEvidenceResult(
                server,
                summary,
                contract,
                retention.recordEvidence,
              );
          return progress.complete(response);
        }
        const response =
          !analyzed.ok || detail === "summary"
            ? deliverEvidenceResult(
                server,
                analyzed.ok
                  ? summarizeRetainedAnalysis(
                      analyzed.value.evidence,
                      retention,
                    )
                  : analyzed,
                contract,
                retention.recordEvidence,
              )
            : analyzed.value.recorded === undefined
              ? deliverEvidenceResult(
                  server,
                  ok(analyzed.value.evidence),
                  contract,
                  retention.recordEvidence,
                )
              : server.delivery.toEvidenceToolResult(
                  analyzed.value.evidence,
                  contract,
                  analyzed.value.recorded,
                  undefined,
                  retention.recordEvidence,
                );
        return progress.complete(response);
      },
    );
    return admitted.ok
      ? admitted.value
      : server.delivery.toErrorToolResult(
          admitted.error,
          contract.returnsTargetContent,
        );
  };

const deliveryDetail = (
  rawInput: unknown,
): {
  readonly detail: unknown;
  readonly input: unknown;
} => {
  if (
    typeof rawInput !== "object" ||
    rawInput === null ||
    !("detail" in rawInput)
  )
    return { detail: undefined, input: rawInput };
  const { detail, ...input } = rawInput;
  return { detail, input };
};
