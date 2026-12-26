import {
  cliInputFields,
  type CliErrorEnvelope,
  type CliInputFields,
  type CliInputReason,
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

interface CliInputSource {
  readonly path: string;
  readonly reason?: CliInputReason;
}

export class CliInputFailure {
  constructor(
    readonly analysis: AnalysisError,
    readonly source?: CliInputSource,
    readonly callerLifetime: AnalysisCallerLifetime = "continuing",
  ) {}
}

export type CliCommandFailure =
  | AnalysisError
  | CliInputFailure
  | AnalysisErrorProjection;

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
  fields: CliInputFields,
): AnalysisErrorProjection =>
  fields.input_path === undefined && fields.input_reason === undefined
    ? parsed
    : { ...parsed, details: { ...parsed.details, ...fields } };

export const cliOperationFailurePayload = (
  value: unknown,
): AnalysisErrorProjection | undefined => {
  if (!isRecord(value)) return undefined;
  const split = readCliErrorDocument(value);
  if (split !== undefined) {
    const { envelope, projection: parsed } = split;
    if (envelope === undefined) return parsed;
    const { error: _label, ...fields } = envelope;
    return withInputFields(parsed, fields);
  }
  if (isRecord(value.error)) {
    const nested = analysisErrorProjectionSchema.safeParse(value.error);
    if (nested.success) return value.error as AnalysisErrorProjection;
  }
  return undefined;
};

export class CliAnalysisFailure extends CliOutcome<AnalysisErrorProjection> {
  constructor(
    readonly projection: AnalysisErrorProjection,
    readonly envelope?: CliErrorEnvelope,
  ) {
    const { error, ...fields } = envelope ?? { error: undefined };
    super(
      error === undefined ? projection : { error, ...projection, ...fields },
      canonicalFailure(withInputFields(projection, fields)),
    );
  }

  withProjection(projection: AnalysisErrorProjection): CliAnalysisFailure {
    return projection === this.projection
      ? this
      : new CliAnalysisFailure(projection, this.envelope);
  }
}

export const cliNestedAnalysisFailure = (
  projection: AnalysisErrorProjection,
): CliOutcome<JsonValue> =>
  new CliOutcome({ error: projection }, canonicalFailure(projection));

export const cliAnalysisFailure = (
  projection: AnalysisErrorProjection,
  errorLabel?: string,
): CliAnalysisFailure =>
  new CliAnalysisFailure(
    projection,
    errorLabel === undefined ? undefined : { error: errorLabel },
  );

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
    return new CliAnalysisFailure(projection, {
      error: "Application workflow failed",
      ...cliInputFields(failure.source?.path, failure.source?.reason),
    });
  }
  return cliAnalysisFailure(failure, errorLabel);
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
