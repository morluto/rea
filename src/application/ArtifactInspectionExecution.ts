import type { z } from "zod";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import type { Evidence } from "../domain/evidence.js";
import { err, type Result } from "../domain/result.js";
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

/** Shared single-operation artifact inspection runner for CLI, MCP, and SDK services. */
export interface ArtifactInspectionSpec<TInput, TParameters, TReport> {
  readonly operation: string;
  readonly inputSchema: z.ZodType<TInput>;
  readonly outputSchema: z.ZodType<TReport>;
  readonly provider: ArtifactInspectionPort<TParameters, TReport>;
  readonly invalidOutputMessage: string;
  readonly toParameters: (input: TInput) => TParameters;
  /**
   * Check untrusted provider output before schema parsing. Recursive schemas
   * must reject cycles and over-deep trees here, before Zod follows them.
   */
  readonly prevalidateReport?: (report: unknown) => boolean;
  readonly validateReport: (
    report: TReport,
    parameters: TParameters,
  ) => boolean;
  readonly buildEvidence: (
    report: TReport,
    identity: ProviderIdentity,
    parameters: TParameters,
  ) => Evidence;
  /** The provider retains a complete report when finalization fails. */
  readonly retainCompletedReport?: true;
  readonly selectRetainedView?: (
    input: TInput,
  ) => AnalysisViewRequest | undefined;
}

const NO_RETENTION: AnalysisViewRetention = {
  evidenceById: undefined,
  recordEvidence: undefined,
};

/**
 * Parse caller input, enforce optional retained-view session ownership, run
 * the provider, validate its report shape and invariants, wrap in Evidence,
 * and apply late-abort and optional retained-view projection once.
 */
export const executeArtifactInspection = async <TInput, TParameters, TReport>(
  spec: ArtifactInspectionSpec<TInput, TParameters, TReport>,
  rawInput: unknown,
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
  const retainedView = spec.selectRetainedView?.(input.value);
  if (retainedView !== undefined) {
    const ready = requireAnalysisViewRetention(spec.operation, retention);
    if (!ready.ok) return ready;
  }
  const parameters = spec.toParameters(input.value);
  const inspected = await spec.provider.inspect(parameters, options);
  const report = inspected.ok
    ? inspected.value
    : spec.retainCompletedReport === true
      ? inspected.error.partialObservation
      : undefined;
  if (!inspected.ok && report === undefined) return inspected;
  if (spec.prevalidateReport?.(report) === false)
    return inspected.ok
      ? err(new AnalysisOutputError(spec.operation, spec.invalidOutputMessage))
      : inspected;
  const checked = spec.outputSchema.safeParse(report);
  if (!checked.success || !spec.validateReport(checked.data, parameters))
    return inspected.ok
      ? err(new AnalysisOutputError(spec.operation, spec.invalidOutputMessage))
      : inspected;
  const evidence = spec.buildEvidence(
    checked.data,
    spec.provider.identity,
    parameters,
  );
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
