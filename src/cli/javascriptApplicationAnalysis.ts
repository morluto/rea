import { z } from "zod";
import type { Logger } from "pino";
import { JAVASCRIPT_APPLICATION_CONTRACT } from "../contracts/javascript/javascriptApplicationContract.js";
import type { ToolOperationName } from "../contracts/toolContracts.js";
import {
  registerContractCommand,
  type ContractCommandContext,
} from "./contractCommand.js";
import type { CliInstance } from "./types.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import { publishCliAnalysisEvidence } from "./analysisEvidenceDelivery.js";
import { JAVASCRIPT_APPLICATION_PROVIDER } from "../domain/investigationProviders.js";
import { createProgressReporter } from "../ports/ProgressReporter.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { completeProviderEvidence } from "../application/ProviderOperationExecution.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { javaScriptSourcePathsSchema } from "../domain/javascript/javascriptSourceSelection.js";
import { parseCliJsonInput } from "./cliJsonInput.js";
import { writeCliProgressLine } from "./cliProgress.js";
import { ownCliProcessResource } from "./cliResources.js";
import type { AnalysisCallerLifetime } from "../domain/analysisErrorBase.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { projectCliAnalysisResult } from "./projectCliAnalysisResult.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { artifactCloseFailureDialect } from "../providers/artifactCloseFailure.js";

const OPERATION =
  "analyze_javascript_application" as const satisfies ToolOperationName;
const CLI_ERROR = "JavaScript application analysis failed";
/** At most one per-source progress line a second; the newest is at most a second old. */
const CLI_SOURCE_PROGRESS_INTERVAL_MS = 1000;

/**
 * Combine repeated `--source-path` values with `--source-paths-json`, an inline
 * JSON array or a JSON file. A file keeps large selections below the host
 * command-line limit; entries remain exact application-relative paths and are
 * not resolved against the working directory.
 */
export const cliJavaScriptSourcePaths = async (
  sourcePath: readonly string[] | undefined,
  sourcePathsJson: string | undefined,
  signal?: AbortSignal,
): Promise<
  | { readonly ok: true; readonly value: readonly string[] | undefined }
  | { readonly ok: false; readonly error: JsonValue }
> => {
  if (sourcePathsJson === undefined) return { ok: true, value: sourcePath };
  const input = await parseCliJsonInput(sourcePathsJson, OPERATION, signal);
  if (!input.ok) return input;
  const parsed = javaScriptSourcePathsSchema.safeParse(input.value);
  if (!parsed.success)
    return {
      ok: false,
      error: cliError(
        analysisInputErrorFromIssues(
          OPERATION,
          parsed.error.issues.map((issue) => ({
            ...issue,
            path: ["source_paths_json", ...issue.path],
          })),
          { source_paths_json: input.value },
        ),
      ),
    };
  return { ok: true, value: [...(sourcePath ?? []), ...parsed.data] };
};

/**
 * JavaScript resources for one CLI host. Reusable hosts park healthy workers;
 * invocation hosts finalize them before returning analysis. Hosts do not share scopes.
 */
export class CliJavaScriptAnalysisHost {
  #retainedScope: ArtifactResourceScope | undefined;
  /** Concurrent callers share one shutdown attempt; failed close stays retryable. */
  #closing: Promise<void> | undefined;

  constructor(readonly callerLifetime: AnalysisCallerLifetime = "continuing") {}

  scope(): ArtifactResourceScope {
    this.#retainedScope ??= new ArtifactResourceScope();
    return this.#retainedScope;
  }

  /**
   * Stop this host's worker. Overlapping callers share the attempt in flight.
   * The scope stays owned when shutdown fails, so the next call retries.
   */
  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    const scope = this.#retainedScope;
    if (scope === undefined) return Promise.resolve();
    let published: Promise<void>;
    published = scope
      .close()
      .then(() => {
        if (this.#retainedScope === scope) this.#retainedScope = undefined;
      })
      .finally(() => {
        if (this.#closing === published) this.#closing = undefined;
      });
    this.#closing = published;
    return published;
  }
}

/** Process CLI host used when a caller does not pass its own host. */
const processJavaScriptAnalysis = new CliJavaScriptAnalysisHost();

ownCliProcessResource("javascript-analysis", () =>
  processJavaScriptAnalysis.close(),
);

/** Execute the shared CLI boundary for static JavaScript analysis. */
export const runCliJavaScriptApplicationAnalysis = async (
  input: unknown,
  environment: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
  delivery?: {
    readonly callerInputPath?: string;
    readonly detail: "complete" | "summary" | undefined;
    readonly evidenceOutput: string | undefined;
    readonly view?: AnalysisViewRequest;
  },
  host: CliJavaScriptAnalysisHost = processJavaScriptAnalysis,
): Promise<JsonValue> => {
  const [{ analyzeJavaScriptApplication }, { javascriptSourceAnalysis }] =
    await Promise.all([
      import("../application/javascript/JavaScriptApplicationService.js"),
      import("../composition/javascriptSourceAnalysis.js"),
    ]);
  // Every stage is reported once, while the per-source stream is coalesced:
  // it alternates six phases per file, so a per-phase bound would print
  // nearly every update into the agent's context.
  const progress = createProgressReporter(
    async (update) => {
      writeCliProgressLine(update);
    },
    { minimumIntervalMs: 0, streamIntervalMs: CLI_SOURCE_PROGRESS_INTERVAL_MS },
  );
  const resources = host.scope();
  let result: Awaited<ReturnType<typeof analyzeJavaScriptApplication>>;
  try {
    result = await analyzeJavaScriptApplication(input, resources, {
      sourceAnalysis: javascriptSourceAnalysis,
      environment,
      progress,
      ...(signal === undefined ? {} : { signal }),
    });
  } finally {
    // No deferred progress line may follow the result on a reused host.
    progress.close();
  }
  let completedBeforeCleanup:
    | ReturnType<typeof completeProviderEvidence>
    | undefined;
  try {
    // Retry failed owners without stopping a healthy parked worker.
    await resources.retryCleanup();
  } catch (cause: unknown) {
    const failure = classifyProviderFailure(
      cause,
      artifactCloseFailureDialect(
        JAVASCRIPT_APPLICATION_PROVIDER.id,
        OPERATION,
        "JavaScript application resources",
      ),
    );
    const completed = result.ok
      ? completeProviderEvidence(result.value, signal)
      : result;
    if (completed.ok) {
      completedBeforeCleanup = completed;
      failure.retainPartialObservation(completed.value);
    }
    result = {
      ok: false,
      error: completed.ok
        ? failure
        : analysisErrorWithCleanupDependencies(
            completed.error,
            failure,
            "analyze_javascript_application",
          ),
    };
  }
  if (host.callerLifetime === "invocation") {
    const finalized = await finishAnalysisCommand(
      async () => result,
      host,
      JAVASCRIPT_APPLICATION_PROVIDER.id,
      OPERATION,
      signal ?? new AbortController().signal,
      undefined,
      {
        recoverResolvedCleanup: () =>
          completedBeforeCleanup?.ok ? completedBeforeCleanup.value : undefined,
      },
    );
    const output = finalized.ok
      ? finalized
      : { ok: false as const, error: { error: CLI_ERROR, ...finalized.error } };
    return delivery === undefined
      ? projectCliAnalysisResult(output)
      : publishCliAnalysisEvidence(output, {
          ...delivery,
          operation: OPERATION,
          signal: signal ?? new AbortController().signal,
        });
  }
  const completed = result.ok
    ? completeProviderEvidence(result.value, signal)
    : result;
  const finalized = completed.ok
    ? completed
    : { ok: false as const, error: cliError(completed.error) };
  return delivery === undefined
    ? finalized.ok
      ? finalized.value
      : finalized.error
    : publishCliAnalysisEvidence(finalized, {
        ...delivery,
        operation: "analyze_javascript_application",
        signal: signal ?? new AbortController().signal,
      });
};

const cliError = (
  error: Parameters<typeof projectAnalysisError>[0],
): JsonValue => ({
  error: CLI_ERROR,
  ...projectAnalysisError(error),
});

/**
 * How the CLI spells `analyze_javascript_application` beyond its contract:
 * the target positional, the artifact-format and source-path names, and the
 * options whose values may be JSON files rather than argv text.
 */
export const javaScriptApplicationCliProjection = (target: string) =>
  ({
    positionals: ["input_path"],
    callerPaths: ["input_path"],
    fields: {
      input_path: { name: "path", description: target },
      format: {
        name: "artifactFormat",
        description: "Application artifact format",
      },
      source_paths: { name: "sourcePath" },
      integrity_policy: {
        description:
          "Behavior when declared application integrity does not match",
      },
      semantic_precision: {
        description:
          "Inline JSON or JSON file with per-source semantic_precision evaluator budgets; independent of graph retention and worker memory.",
      },
      semantic_analysis: {
        description:
          "complete (default) builds semantic analysis for every selected source; structure-only returns static and application-graph facts without semantic analysis.",
      },
    },
    jsonInputs: {
      semantic_precision:
        "semanticPrecision must be inline JSON or a JSON file path",
    },
    cliOptions: {
      sourcePathsJson: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Inline JSON array or JSON file path of exact inventoried file paths relative to the application root, selected after any --source-path values. Use a file for selections that exceed the host command-line limit.",
        ),
    },
  }) as const;

/**
 * Run `analyze_javascript_application` on its admitted contract input,
 * adding the file-backed source selection and
 * delivering Evidence as the caller selected.
 */
export const runJavaScriptApplicationCommand =
  (
    environment: Readonly<Record<string, string | undefined>>,
    host: CliJavaScriptAnalysisHost = processJavaScriptAnalysis,
  ) =>
  async (
    input: {
      readonly input_path: string;
      readonly source_paths?: readonly string[] | undefined;
    },
    {
      signal,
      delivery,
      cliOptions,
    }: ContractCommandContext<{
      readonly sourcePathsJson?: string | undefined;
    }>,
  ): Promise<JsonValue> => {
    const sourcePaths = await cliJavaScriptSourcePaths(
      input.source_paths,
      cliOptions.sourcePathsJson,
      signal,
    );
    if (!sourcePaths.ok) return sourcePaths.error;
    return runCliJavaScriptApplicationAnalysis(
      {
        ...input,
        ...(sourcePaths.value === undefined
          ? {}
          : { source_paths: sourcePaths.value }),
      },
      environment,
      signal,
      delivery === undefined
        ? undefined
        : { ...delivery, callerInputPath: input.input_path },
      host,
    );
  };

export const registerJavaScriptApplicationCommand = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<Record<string, string | undefined>>,
  javascriptAnalysis?: CliJavaScriptAnalysisHost,
): void => {
  registerContractCommand(
    cli,
    logger,
    JAVASCRIPT_APPLICATION_CONTRACT,
    {
      description:
        "Statically reconstruct a local JavaScript/Electron application",
      ...javaScriptApplicationCliProjection(
        "ASAR or extracted application path",
      ),
      evidenceDelivery: true,
      viewDelivery: { invalidJson: "view must be valid JSON" },
    },
    runJavaScriptApplicationCommand(environment, javascriptAnalysis),
  );
};
