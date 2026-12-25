import {
  type CliErrorEnvelopeFields,
  readCliErrorDocument,
} from "./contracts/errorSchemas.js";
import { analysisErrorProjectionSchema } from "./domain/analysisErrorProjectionSchema.js";
import {
  type AnalysisCallerLifetime,
  AnalysisError,
} from "./domain/analysisErrorBase.js";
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

type CliInputFields = Omit<CliErrorEnvelopeFields, "error">;

export class CliInputFailure {
  constructor(
    readonly analysis: AnalysisError,
    readonly input: CliInputFields = {},
    readonly callerLifetime: AnalysisCallerLifetime = "continuing",
  ) {}
}

export type CliCommandFailure = AnalysisError | CliInputFailure | JsonValue;

type CliFailure =
  | {
      readonly kind: "analysis";
      readonly projection: AnalysisErrorProjection;
      readonly identity: CliFailureIdentity;
    }
  | { readonly kind: "completedReport" | "command" };

export class CliOutcome<Value = unknown> {
  constructor(
    readonly value: Value,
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

const withInputFields = (
  parsed: AnalysisErrorProjection,
  envelope: CliInputFields,
): AnalysisErrorProjection => {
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
};

export const cliOperationFailurePayload = (
  value: unknown,
): AnalysisErrorProjection | undefined => {
  if (!isRecord(value)) return undefined;
  const split = readCliErrorDocument(value);
  if (split !== undefined) {
    const { envelope, projection: parsed } = split;
    if (envelope === undefined) return parsed;
    return withInputFields(parsed, envelope);
  }
  if (isRecord(value.error)) {
    const nested = analysisErrorProjectionSchema.safeParse(value.error);
    if (nested.success) return value.error as AnalysisErrorProjection;
  }
  return undefined;
};

export const cliNestedAnalysisFailure = (
  projection: AnalysisErrorProjection,
): CliOutcome<JsonValue> =>
  new CliOutcome({ error: projection }, canonicalFailure(projection));

export const cliAnalysisFailure = (
  projection: AnalysisErrorProjection,
  errorLabel?: string,
): CliOutcome<JsonValue> =>
  new CliOutcome(
    errorLabel === undefined
      ? projection
      : { error: errorLabel, ...projection },
    canonicalFailure(projection),
  );

export const cliOutcomeFromProjection = <Value>(
  result: Result<Value, AnalysisErrorProjection>,
  errorLabel?: string,
): CliOutcome<Value | JsonValue> =>
  result.ok
    ? new CliOutcome(result.value)
    : cliAnalysisFailure(result.error, errorLabel);

export const cliOutcomeFromResult = <Value>(
  result: Result<Value, CliCommandFailure>,
  errorLabel?: string,
): CliOutcome<Value | JsonValue> =>
  result.ok
    ? new CliOutcome(result.value)
    : cliFailureOutcome(result.error, errorLabel);

export const cliFailureOutcome = (
  failure: CliCommandFailure,
  errorLabel?: string,
): CliOutcome<JsonValue> => {
  if (failure instanceof AnalysisError)
    return cliAnalysisFailure(projectAnalysisError(failure), errorLabel);
  if (failure instanceof CliInputFailure) {
    const projection = projectAnalysisError(
      failure.analysis,
      failure.callerLifetime,
    );
    return new CliOutcome(
      { error: "Application workflow failed", ...projection, ...failure.input },
      canonicalFailure(withInputFields(projection, failure.input)),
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
