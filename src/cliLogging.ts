import { readCliErrorDocument } from "./contracts/errorSchemas.js";
import { analysisErrorProjectionSchema } from "./domain/analysisErrorProjectionSchema.js";
import { AnalysisError } from "./domain/analysisErrorBase.js";
import {
  projectAnalysisError,
  type AnalysisErrorProjection,
} from "./domain/analysisErrorProjection.js";
import type { Result } from "./domain/result.js";
import type { Logger } from "pino";
import { isRecord } from "./kernel/isRecord.js";

export type CliFailureIdentity = Pick<
  AnalysisErrorProjection,
  "code" | "category" | "retryable"
>;

type CliFailure =
  | {
      readonly kind: "analysis";
      readonly projection: AnalysisErrorProjection;
      readonly identity: CliFailureIdentity;
    }
  | { readonly kind: "completedReport" | "command" };

/** One invocation owns its verdict, even when two commands return the same object. */
export class CliOutcome {
  constructor(
    readonly value: unknown,
    readonly failure?: CliFailure,
  ) {}

  get failurePayload(): unknown {
    return this.failure?.kind === "analysis"
      ? this.failure.projection
      : this.failure === undefined
        ? undefined
        : this.value;
  }

  /** CLI spelling changes the error document, never the command's verdict. */
  projectFailure(project: <T>(value: T) => T): CliOutcome {
    if (this.failure?.kind !== "analysis") return this;
    const value = project(this.value);
    if (value === this.value) return this;
    const projection =
      this.failure.projection === this.value
        ? (value as AnalysisErrorProjection)
        : project(this.failure.projection);
    return new CliOutcome(value, { ...this.failure, projection });
  }
}

const canonicalFailure = (projection: AnalysisErrorProjection): CliFailure => ({
  kind: "analysis",
  projection,
  identity: {
    code: projection.code,
    category: projection.category,
    retryable: projection.retryable,
  },
});

/** Return the canonical failure projection owned by the CLI result boundary. */
export const cliOperationFailurePayload = (
  value: unknown,
): AnalysisErrorProjection | undefined => {
  if (!isRecord(value)) return undefined;
  const split = readCliErrorDocument(value);
  if (split !== undefined) {
    const { envelope, projection: parsed } = split;
    if (envelope === undefined) return parsed;
    const { input_path: inputPath, input_reason: inputReason } = envelope;
    if (inputPath === undefined && inputReason === undefined) return parsed;
    return {
      ...parsed,
      details: {
        ...parsed.details,
        ...(inputPath === undefined ? {} : { input_path: inputPath }),
        ...(inputReason === undefined ? {} : { input_reason: inputReason }),
      },
    };
  }
  if (isRecord(value.error)) {
    const nested = analysisErrorProjectionSchema.safeParse(value.error);
    if (nested.success) return value.error as AnalysisErrorProjection;
  }
  return undefined;
};

/** Compatibility boundary for handlers still returning pre-projected CLI JSON. */
export const projectedCliOutcome = (value: unknown): CliOutcome => {
  if (value instanceof CliOutcome) return value;
  const projection = cliOperationFailurePayload(value);
  return new CliOutcome(
    value,
    projection === undefined ? undefined : canonicalFailure(projection),
  );
};

/** Keep the producer's verdict even when a successful document looks like an error. */
export const cliOutcomeFromResult = (
  result: Result<unknown, unknown>,
  errorLabel?: string,
): CliOutcome => {
  if (result.ok) return new CliOutcome(result.value);
  if (result.error instanceof AnalysisError) {
    const projection = projectAnalysisError(result.error);
    return new CliOutcome(
      errorLabel === undefined
        ? projection
        : { error: errorLabel, ...projection },
      canonicalFailure(projection),
    );
  }
  const projection = cliOperationFailurePayload(result.error);
  return new CliOutcome(
    result.error,
    projection === undefined
      ? { kind: "command" }
      : canonicalFailure(projection),
  );
};

export const isCliOperationFailure = (value: unknown): boolean =>
  cliOperationFailurePayload(value) !== undefined;

/** A returned value is data unless its owner supplies a different verdict. */
export const logCliCommand = <Value>(
  logger: Logger,
  command: string,
  execute: () => Promise<Value>,
  verdict?: (value: Value) => boolean | "completedReport",
): Promise<CliOutcome> =>
  logOutcome(logger, command, async () => {
    const value = await execute();
    const failed = verdict?.(value);
    return new CliOutcome(
      value,
      failed
        ? { kind: failed === "completedReport" ? "completedReport" : "command" }
        : undefined,
    );
  });

/** Add the command's legacy label only to typed analysis errors. JSON input failures already carry their own envelope. */
export const logCliResult = (
  logger: Logger,
  command: string,
  errorLabel: string,
  execute: () => Promise<Result<unknown, unknown>>,
): Promise<CliOutcome> =>
  logOutcome(logger, command, async () =>
    cliOutcomeFromResult(await execute(), errorLabel),
  );

/** Adapt mixed success and projected error documents before logging. */
export const logProjected = (
  logger: Logger,
  command: string,
  execute: () => Promise<unknown>,
): Promise<CliOutcome> =>
  logOutcome(logger, command, async () => projectedCliOutcome(await execute()));

const logOutcome = async (
  logger: Logger,
  command: string,
  execute: () => Promise<CliOutcome>,
): Promise<CliOutcome> => {
  const startedAt = performance.now();
  let outcome: CliOutcome | undefined;
  try {
    outcome = await execute();
    return outcome;
  } catch (cause: unknown) {
    if (!(cause instanceof AnalysisError)) throw cause;
    return cliOutcomeFromResult({ ok: false, error: cause });
  } finally {
    const failed = outcome === undefined || outcome.failure !== undefined;
    if (failed) process.exitCode ||= 1;
    logger[failed ? "error" : "info"](
      {
        command,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        status: failed ? "error" : "ok",
      },
      failed ? "CLI command failed" : "CLI command completed",
    );
  }
};
