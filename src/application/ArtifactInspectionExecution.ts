import { setImmediate } from "node:timers/promises";
import type { z } from "zod";
import type {
  AnalysisError,
  AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import {
  type AnalysisCancelledError,
  AnalysisOutputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import type { Evidence } from "../domain/evidence.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../ports/AnalysisProvider.js";
import { parseAnalysisInput } from "./AnalysisInput.js";
import {
  requireAnalysisViewRetention,
  type AnalysisViewRetention,
} from "./analysisView/AnalysisViewRetention.js";
import {
  completeProviderEvidence,
  retainCompletedArtifactEvidence,
} from "./ProviderOperationExecution.js";

/** Provider boundary for a single-operation artifact inspection. */
export interface ArtifactInspectionPort<TParameters, TReport> {
  readonly identity: ProviderIdentity;
  inspect(
    input: TParameters,
    options?: ExecutionOptions,
  ): Promise<Result<TReport, AnalysisError>>;
}

/** Cooperative Evidence assembly preserving the validated report on cancellation. */
interface CooperativeArtifactEvidenceSpec<TParameters, TReport> {
  readonly steps: (
    report: TReport,
    identity: ProviderIdentity,
    parameters: TParameters,
  ) => Generator<void, Evidence>;
  readonly partialObservation: (report: TReport) => AnalysisPartialObservation;
}

/** Shared single-operation artifact inspection runner for CLI, MCP, and SDK services. */
interface ArtifactInspectionSpec<TInput, TParameters, TReport> {
  readonly operation: string;
  readonly inputSchema: z.ZodType<TInput>;
  readonly outputSchema: z.ZodType<TReport>;
  readonly provider: ArtifactInspectionPort<TParameters, TReport>;
  readonly invalidOutputMessage: string;
  readonly checkInput?: (input: TInput) => Result<void, AnalysisError>;
  readonly validateReport: (
    report: TReport,
    parameters: TParameters,
  ) => boolean;
  readonly buildEvidence:
    | ((
        report: TReport,
        identity: ProviderIdentity,
        parameters: TParameters,
      ) => Evidence)
    | CooperativeArtifactEvidenceSpec<TParameters, TReport>;
  /** The provider retains a complete report when finalization fails. */
  readonly retainCompletedReport?: true;
  readonly selectRetainedView?: (
    input: TInput,
  ) => AnalysisViewRequest | undefined;
}

/** Match the selected artifact path before checking provider-specific report facts. */
export const reportAtPath =
  <Report extends { readonly artifact: { readonly path: string } }, Parameters>(
    validate: (report: Report, parameters: Parameters) => boolean,
  ) =>
  (
    report: Report,
    parameters: Parameters & { readonly path: string },
  ): boolean =>
    report.artifact.path === parameters.path && validate(report, parameters);

const NO_RETENTION: AnalysisViewRetention = {
  evidenceById: undefined,
  recordEvidence: undefined,
};

const drainCooperativeEvidenceSteps = async (
  steps: Generator<void, Evidence>,
  operation: string,
  signal: AbortSignal | undefined,
  partialObservation: AnalysisPartialObservation,
): Promise<Result<Evidence, AnalysisCancelledError>> => {
  let completed = false;
  try {
    for (;;) {
      if (signal?.aborted === true) {
        return err(cancelledBy(operation, signal, { partialObservation }));
      }
      const next = steps.next();
      if (next.done === true) {
        completed = true;
        return ok(next.value);
      }
      await setImmediate(undefined, signal === undefined ? {} : { signal });
    }
  } catch (cause) {
    if (signal?.aborted === true) {
      return err(cancelledBy(operation, signal, { partialObservation }));
    }
    throw cause;
  } finally {
    if (!completed) steps.return(undefined as never);
  }
};

/** Execute a provider with the parsed caller input. */
export const executeArtifactInspection = <TInput, TReport>(
  spec: ArtifactInspectionSpec<TInput, TInput, TReport> & {
    readonly toParameters?: never;
  },
  rawInput: unknown,
  options?: ExecutionOptions,
  retention?: AnalysisViewRetention,
): Promise<Result<Evidence, AnalysisError>> =>
  runArtifactInspection(spec, rawInput, (input) => input, options, retention);

/** Execute through an explicit projection when provider parameters differ. */
export const executeMappedArtifactInspection = <TInput, TParameters, TReport>(
  spec: ArtifactInspectionSpec<TInput, TParameters, TReport> & {
    readonly toParameters: (input: TInput) => TParameters;
  },
  rawInput: unknown,
  options?: ExecutionOptions,
  retention?: AnalysisViewRetention,
): Promise<Result<Evidence, AnalysisError>> =>
  runArtifactInspection(
    spec,
    rawInput,
    (input) => spec.toParameters(input),
    options,
    retention,
  );

const runArtifactInspection = async <TInput, TParameters, TReport>(
  spec: ArtifactInspectionSpec<TInput, TParameters, TReport>,
  rawInput: unknown,
  toParameters: (input: TInput) => TParameters,
  options?: ExecutionOptions,
  retention: AnalysisViewRetention = NO_RETENTION,
): Promise<Result<Evidence, AnalysisError>> => {
  const input = parseAnalysisInput(
    spec.operation,
    rawInput,
    spec.inputSchema,
    options?.signal,
  );
  if (!input.ok) return input;
  if (spec.checkInput !== undefined) {
    const checkedInput = spec.checkInput(input.value);
    if (!checkedInput.ok) return checkedInput;
  }
  const retainedView = spec.selectRetainedView?.(input.value);
  if (retainedView !== undefined) {
    const ready = requireAnalysisViewRetention(spec.operation, retention);
    if (!ready.ok) return ready;
  }
  const parameters = toParameters(input.value);
  const inspected = await spec.provider.inspect(parameters, options);
  const report = inspected.ok
    ? inspected.value
    : spec.retainCompletedReport === true
      ? inspected.error.partialObservation
      : undefined;
  if (!inspected.ok && report === undefined) return inspected;
  const checked = spec.outputSchema.safeParse(report);
  if (!checked.success || !spec.validateReport(checked.data, parameters))
    return inspected.ok
      ? err(new AnalysisOutputError(spec.operation, spec.invalidOutputMessage))
      : inspected;
  let evidence: Evidence;
  if (typeof spec.buildEvidence === "function") {
    evidence = spec.buildEvidence(
      checked.data,
      spec.provider.identity,
      parameters,
    );
  } else {
    const partial = spec.buildEvidence.partialObservation(checked.data);
    if (!inspected.ok) {
      retainCompletedArtifactEvidence(inspected.error, partial);
      if (options?.signal?.aborted === true) return inspected;
    }
    const stepped = await drainCooperativeEvidenceSteps(
      spec.buildEvidence.steps(
        checked.data,
        spec.provider.identity,
        parameters,
      ),
      spec.operation,
      options?.signal,
      partial,
    );
    if (!stepped.ok) return inspected.ok ? stepped : inspected;
    evidence = stepped.value;
  }
  if (!inspected.ok) {
    retainCompletedArtifactEvidence(inspected.error, evidence);
    return inspected;
  }
  const completed = completeProviderEvidence(evidence, options?.signal);
  if (!completed.ok || retainedView === undefined) return completed;
  const service = await import("./analysisView/AnalysisViewService.js");
  // The awaited import is the last finalization step; a late abort must not
  // record or project the summary as success.
  const ready = completeProviderEvidence(completed.value, options?.signal);
  if (!ready.ok) return ready;
  return service.projectRetainedAnalysis(ready.value, retention, retainedView);
};
