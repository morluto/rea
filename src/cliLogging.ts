import { readCliErrorDocument } from "./contracts/errorSchemas.js";
import { analysisErrorProjectionSchema } from "./domain/analysisErrorProjectionSchema.js";
import { AnalysisError } from "./domain/analysisErrorBase.js";
import {
  projectAnalysisError,
  type AnalysisErrorProjection,
} from "./domain/analysisErrorProjection.js";
import type { JsonValue } from "./domain/jsonValue.js";
import type { Result } from "./domain/result.js";
import type { Logger } from "pino";
import { isRecord } from "./kernel/isRecord.js";

export type CliFailureIdentity = Pick<
  AnalysisErrorProjection,
  "code" | "category" | "retryable"
>;

type CliCommandFailure = AnalysisError | JsonValue;

type CliFailure =
  | {
      readonly kind: "analysis";
      readonly projection: AnalysisErrorProjection;
      readonly identity: CliFailureIdentity;
    }
  | { readonly kind: "completedReport" | "command" };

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

export const projectedCliOutcome = (value: unknown): CliOutcome => {
  if (value instanceof CliOutcome) return value;
  const projection = cliOperationFailurePayload(value);
  return new CliOutcome(
    value,
    projection === undefined ? undefined : canonicalFailure(projection),
  );
};

export const cliOutcomeFromResult = (
  result: Result<unknown, CliCommandFailure>,
  errorLabel?: string,
): CliOutcome =>
  result.ok
    ? new CliOutcome(result.value)
    : cliFailureOutcome(result.error, errorLabel);

export const cliFailureOutcome = (
  failure: CliCommandFailure,
  errorLabel?: string,
): CliOutcome => {
  if (failure instanceof AnalysisError) {
    const projection = projectAnalysisError(failure);
    return new CliOutcome(
      errorLabel === undefined
        ? projection
        : { error: errorLabel, ...projection },
      canonicalFailure(projection),
    );
  }
  const projection = cliOperationFailurePayload(failure);
  return new CliOutcome(
    failure,
    projection === undefined
      ? { kind: "command" }
      : canonicalFailure(projection),
  );
};

export const isCliOperationFailure = (value: unknown): boolean =>
  cliOperationFailurePayload(value) !== undefined;

export const logCliCommand = <Value>(
  logger: Logger,
  command: string,
  execute: () => Promise<Value>,
  verdict?: (value: Value) => boolean | "completedReport",
): Promise<CliOutcome> =>
  logCliOutcome(logger, command, async () => {
    const value = await execute();
    const failed = verdict?.(value);
    return new CliOutcome(
      value,
      failed
        ? { kind: failed === "completedReport" ? "completedReport" : "command" }
        : undefined,
    );
  });

export const logCliResult = (
  logger: Logger,
  command: string,
  errorLabel: string | undefined,
  execute: () => Promise<Result<unknown, CliCommandFailure>>,
): Promise<CliOutcome> =>
  logCliOutcome(logger, command, async () =>
    cliOutcomeFromResult(await execute(), errorLabel),
  );

export const logProjected = (
  logger: Logger,
  command: string,
  execute: () => Promise<unknown>,
): Promise<CliOutcome> =>
  logCliOutcome(logger, command, async () =>
    projectedCliOutcome(await execute()),
  );

export const logCliOutcome = async (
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
    return cliFailureOutcome(cause);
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
