import type { CliInputReason } from "./contracts/errorSchemas.js";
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

export type CliFailureIdentity = Pick<
  AnalysisErrorProjection,
  "code" | "category" | "retryable"
>;

interface CliInputSource {
  readonly path: string;
  readonly reason?: CliInputReason;
}

const cliInputFields = (source?: CliInputSource) => ({
  ...(source === undefined ? {} : { input_path: source.path }),
  ...(source?.reason === undefined ? {} : { input_reason: source.reason }),
});

type CliInputFields = Readonly<ReturnType<typeof cliInputFields>>;
type CliErrorEnvelope = { readonly error: string } & CliInputFields;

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

type CliFailureProjector = (
  failure: AnalysisErrorProjection,
) => AnalysisErrorProjection;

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

  projectFailure(_project: CliFailureProjector): CliOutcome {
    return this;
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
  projection: AnalysisErrorProjection,
  fields: CliInputFields,
): AnalysisErrorProjection =>
  fields.input_path === undefined && fields.input_reason === undefined
    ? projection
    : { ...projection, details: { ...projection.details, ...fields } };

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

  override projectFailure(project: CliFailureProjector): CliAnalysisFailure {
    return this.withProjection(project(this.projection));
  }

  withProjection(projection: AnalysisErrorProjection): CliAnalysisFailure {
    return projection === this.projection
      ? this
      : new CliAnalysisFailure(projection, this.envelope);
  }
}

export class CliNestedAnalysisFailure extends CliOutcome<{
  readonly error: AnalysisErrorProjection;
}> {
  constructor(projection: AnalysisErrorProjection) {
    super({ error: projection }, canonicalFailure(projection));
  }

  override projectFailure(
    project: CliFailureProjector,
  ): CliNestedAnalysisFailure {
    const projection = project(this.value.error);
    return projection === this.value.error
      ? this
      : new CliNestedAnalysisFailure(projection);
  }
}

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
      ...cliInputFields(failure.source),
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
