import { markCommandPublicationCommitted } from "./commandCancellation.js";
import { directAnalysisOutcome } from "./directAnalysisFailure.js";
import {
  cliOutcomeFromResult,
  CliOutcome,
  cliAnalysisFailure,
  cliFailureOutcome,
} from "../cliLogging.js";
import { cliPublicationInvocation } from "./cliEvidencePublication.js";
import type { Logger } from "pino";

import type { DirectAnalysis } from "../composition/directAnalysis.js";
import type { ArtifactAnalysisOperation } from "../contracts/artifactToolContracts.js";
import { openBinaryTargetSelection } from "../contracts/sessionLifecycleInputs.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { CallerInputPaths, Evidence } from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { AnalysisProviderSelector } from "../domain/providerSelection.js";
import type { Result } from "../domain/result.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import { finalizedResult, runOwned } from "../providers/runOwned.js";
import {
  ArtifactResourceScope,
  closeArtifactScope,
} from "../resources/index.js";
import {
  deliverCliAnalysisEvidence,
  publishCliAnalysisEvidence,
} from "./analysisEvidenceDelivery.js";
import { finishCliEvidenceCommand } from "./cliEvidenceCallerPath.js";
import type {
  CliEvidenceTargetSelection,
  ContractCommandContext,
} from "./contractCommand.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { cliProgressReporter } from "./cliProgress.js";
import { projectCliInputFields } from "./projectCliAnalysisResult.js";

export interface EvidenceInspectionService {
  readonly successIsCommitted?: true;
  inspect(
    input: unknown,
    options: { readonly signal: AbortSignal },
  ): Promise<Result<Evidence, AnalysisError>>;
  close(): Promise<void>;
}

export const bindProviderInspection =
  <Operation>(
    service: {
      execute(
        operation: Operation,
        ...args: Parameters<EvidenceInspectionService["inspect"]>
      ): ReturnType<EvidenceInspectionService["inspect"]>;
    },
    provider: Pick<EvidenceInspectionService, "close">,
  ) =>
  (operation: Operation) =>
  (): EvidenceInspectionService => ({
    inspect: (input, options) => service.execute(operation, input, options),
    close: () => provider.close(),
  });

export const createArtifactInspectionService = (
  provider: { readonly id: string },
  operation: string,
  inspect: (
    input: unknown,
    resources: ArtifactResourceScope,
    signal: AbortSignal,
  ) => ReturnType<EvidenceInspectionService["inspect"]>,
): EvidenceInspectionService => {
  const resources = new ArtifactResourceScope();
  return {
    inspect: (input, { signal }) => inspect(input, resources, signal),
    close: () => closeArtifactScope(resources, provider, operation),
  };
};

interface InspectionPaths {
  readonly path: string;
  readonly others?: CallerInputPaths;
}

const callerSpellings = (
  context: ContractCommandContext,
  primary = "path",
): InspectionPaths => {
  const { [primary]: path, ...others } = context.callerInputs;
  if (typeof path !== "string")
    throw new Error(
      `${context.operation} has no caller path field named ${primary}`,
    );
  return Object.keys(others).length === 0 ? { path } : { path, others };
};

interface PathInspection extends InspectionPaths {
  readonly service: EvidenceInspectionService;
  readonly providerId: string;
  readonly delivery?: ContractCommandContext["delivery"];
}

const inspectPath = (
  input: unknown,
  { operation, signal }: ContractCommandContext,
  { service, providerId, path, others, delivery }: PathInspection,
) => {
  const run = () => service.inspect(input, { signal });
  if (delivery === undefined)
    return finishCliEvidenceCommand(
      path,
      run,
      service,
      providerId,
      operation,
      signal,
      others,
      service.successIsCommitted,
    ).then((result) => {
      if (result.ok && service.successIsCommitted === true)
        markCommandPublicationCommitted(signal);
      return cliOutcomeFromResult(result);
    });
  return deliverCliAnalysisEvidence({
    callerInputPath: path,
    ...(others === undefined ? {} : { callerInputPaths: others }),
    run,
    service,
    providerId,
    operation,
    signal,
    ...delivery,
  });
};

export const inspectProviderPath =
  (service: () => EvidenceInspectionService, providerId: string) =>
  (input: { readonly path: string }, context: ContractCommandContext) =>
    inspectPath(input, context, {
      service: service(),
      providerId,
      path: input.path,
      delivery: context.delivery,
    });

export const inspectWithService =
  (
    service: () =>
      | EvidenceInspectionService
      | Promise<EvidenceInspectionService>,
    providerId: string,
    primary = "path",
  ) =>
  async (input: unknown, context: ContractCommandContext) => {
    const spellings = callerSpellings(context, primary);
    return inspectPath(input, context, {
      service: await service(),
      providerId,
      ...spellings,
    });
  };

export const runOnSessionTarget =
  (
    runProviderAnalysis: DirectAnalysis["runProviderAnalysis"],
    logger: Logger,
  ) =>
  async (input: object, context: ContractCommandContext) => {
    const { sessionTarget, operation, signal, delivery, opening } = context;
    if (sessionTarget === undefined)
      throw new Error(`${operation} declares no session target`);
    const values = input as Readonly<Record<string, JsonValue>>;
    const result = await (Object.keys(opening).length === 0
      ? runProviderAnalysis(
          sessionTarget,
          operation as SessionTargetOperation,
          values,
          logger,
          signal,
        )
      : runProviderAnalysis(
          sessionTarget,
          operation as ArtifactAnalysisOperation,
          values,
          logger,
          signal,
          openBinaryTargetSelection(opening),
        ));
    if (delivery === undefined) return directAnalysisOutcome(result);
    return publishCliAnalysisEvidence(result, {
      operation,
      signal,
      callerInputPath: sessionTarget,
      ...delivery,
    });
  };

type SessionTargetOperation = Parameters<
  DirectAnalysis["runProviderAnalysis"]
>[1];

type DirectAnalysisOperation = Parameters<
  DirectAnalysis["runDirectAnalysis"]
>[1];

const directAnalysisOpening = ({
  provider_id: providerId,
  snapshot_path: snapshotPath,
  ...selection
}: Readonly<Record<string, unknown>>) => ({
  ...openBinaryTargetSelection(selection),
  ...(providerId === undefined
    ? {}
    : { providerId: providerId as AnalysisProviderSelector }),
  ...(snapshotPath === undefined
    ? {}
    : { snapshotPath: snapshotPath as string }),
});

export const runDirectOnTarget =
  (
    runDirectAnalysis: DirectAnalysis["runDirectAnalysis"],
    logger: Logger,
    options: { readonly requireSourceEvidence?: true } = {},
  ) =>
  async (input: object, context: ContractCommandContext) => {
    const { sessionTarget, operation, signal, delivery, opening } = context;
    if (sessionTarget === undefined)
      throw new Error(`${operation} declares no session target`);
    const evidenceOutput = delivery?.evidenceOutput;
    const result = await runDirectAnalysis(
      sessionTarget,
      operation as DirectAnalysisOperation,
      input as Readonly<Record<string, JsonValue>>,
      {
        logger,
        signal,
        progress: cliProgressReporter,
        ...directAnalysisOpening(opening),
        ...(evidenceOutput !== undefined ||
        (delivery !== undefined &&
          delivery.detail === undefined &&
          cliPublicationInvocation().retention !== undefined)
          ? { includeEvidenceSources: true }
          : {}),
      },
    );
    if (delivery === undefined) return directAnalysisOutcome(result);
    if (
      options.requireSourceEvidence === true &&
      result.ok &&
      evidenceOutput !== undefined &&
      result.sourceEvidence === undefined
    )
      return cliFailureOutcome(
        new AnalysisOutputError(
          operation,
          "The CLI session did not return its source Evidence.",
        ).retainPartialObservation(result.value),
      );
    return publishCliAnalysisEvidence(result, {
      operation,
      signal,
      callerInputPath: sessionTarget,
      detail: delivery.detail,
      evidenceOutput,
      rerunRecoversResult: delivery.rerunRecoversResult,
    });
  };

export const runOnEvidenceTargets =
  (
    runSource: (
      target: string,
      parameters: Readonly<Record<string, JsonValue>>,
      signal: AbortSignal,
    ) => Promise<Result<Evidence, AnalysisError>>,
    compose: (
      input: Readonly<Record<string, unknown>>,
      context: ContractCommandContext & {
        readonly evidenceTargets: CliEvidenceTargetSelection;
      },
    ) => Promise<Result<Evidence, AnalysisError>>,
  ) =>
  async (input: object, context: ContractCommandContext) => {
    const { evidenceTargets, operation, signal } = context;
    if (evidenceTargets === undefined)
      throw new Error(`${operation} declares no Evidence targets`);
    const parameters = context.opening as Readonly<Record<string, JsonValue>>;
    const sources: Record<string, Evidence> = {};
    const failureOutcome = (failure: AnalysisError, sourceKey?: string) => {
      for (const [field, evidence] of Object.entries(sources))
        failure.retainArgumentObservation(field, evidence);
      const projection = projectAnalysisError(failure, "invocation");
      return cliAnalysisFailure(
        sourceKey === undefined
          ? projection
          : projectCliInputFields(projection, {
              operation: evidenceTargets.source,
              fields: { path: sourceKey },
              flags: evidenceTargets.sourceFlags,
            }),
        "Analysis failed",
      );
    };
    for (const { field, key, target } of evidenceTargets.targets) {
      const source = await runSource(target, parameters, signal);
      if (!source.ok) return failureOutcome(source.error, key);
      sources[field] = source.value;
    }
    const result = finalizedResult(
      await runOwned(
        async (): Promise<Result<Evidence, AnalysisError>> => {
          try {
            return await compose(
              { ...input, ...sources },
              { ...context, evidenceTargets },
            );
          } catch (cause: unknown) {
            return {
              ok: false,
              error: new AnalysisOutputError(
                operation,
                `${operation} produced invalid output`,
                { cause },
              ),
            };
          }
        },
        {
          providerId: evidenceTargets.source,
          operation,
          signal,
          close: dispatchQueuedInterrupts,
          partial: (value) => value,
        },
      ),
    );
    return result.ok
      ? new CliOutcome(result.value)
      : failureOutcome(result.error);
  };

export const analyzeWithService =
  (service: () => EvidenceInspectionService, providerId: string) =>
  (input: unknown, context: ContractCommandContext) => {
    if (Object.keys(context.callerInputs).length > 0)
      throw new Error(`${context.operation} selects a caller path`);
    const owned = service();
    return finishAnalysisCommand(
      () => owned.inspect(input, { signal: context.signal }),
      owned,
      providerId,
      context.operation,
      context.signal,
    ).then(cliOutcomeFromResult);
  };

export const deliverWithService =
  (
    service: () =>
      | EvidenceInspectionService
      | Promise<EvidenceInspectionService>,
    providerId: string,
  ) =>
  async (input: unknown, context: ContractCommandContext) => {
    const spellings = callerSpellings(context);
    const { delivery } = context;
    if (delivery === undefined)
      throw new Error(`${context.operation} does not declare evidenceDelivery`);
    return inspectPath(input, context, {
      service: await service(),
      providerId,
      ...spellings,
      delivery,
    });
  };

export const deliverCompleteWithService = (
  ...args: Parameters<typeof deliverWithService>
) => {
  const deliver = deliverWithService(...args);
  return (input: object, context: ContractCommandContext) =>
    deliver({ ...input, detail: "complete" }, context);
};
