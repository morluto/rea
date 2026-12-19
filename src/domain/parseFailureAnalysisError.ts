import {
  type ANALYSIS_RESOURCE_KINDS,
  AnalysisTargetFailureError,
  AnalysisResourceConstraintError,
  type ResourceConstraintRecovery,
} from "./analysisErrorCore.js";
import type {
  AnalysisErrorOptions,
  ExclusiveLimitOrRemediation,
} from "./analysisErrorBase.js";
import type { JsonValue } from "./jsonValue.js";
import { ParseFailureError, reportedParseLimit } from "./parseFailure.js";

export const isParseLimit = (
  cause: unknown,
  format: string,
): cause is ParseFailureError<"limit"> =>
  cause instanceof ParseFailureError &&
  cause.failure.kind === "limit" &&
  cause.failure.format === format;

export const parseLimitConstraint = (
  operation: string,
  resource: (typeof ANALYSIS_RESOURCE_KINDS)[number],
  cause: ParseFailureError<"limit">,
  options: ExclusiveLimitOrRemediation<Omit<AnalysisErrorOptions, "cause">> &
    ResourceConstraintRecovery & {
      readonly path?: string | undefined;
      readonly legacyMaximumKey?: string;
      readonly reportedLimitContext?: Readonly<Record<string, JsonValue>>;
      readonly requestSent?: boolean;
    },
): AnalysisResourceConstraintError => {
  const { detail, limit } = cause.failure;
  const { path, legacyMaximumKey, reportedLimitContext, ...errorOptions } =
    options;
  const reportedLimit =
    legacyMaximumKey === undefined
      ? reportedParseLimit(limit)
      : { [legacyMaximumKey]: limit.maximum };
  return new AnalysisResourceConstraintError(
    operation,
    resource,
    path === undefined ? detail : `Selected artifact ${path}: ${detail}`,
    { ...reportedLimitContext, ...reportedLimit },
    { ...errorOptions, cause },
  );
};

export const toolsListPageBudgetConstraint = (
  budget: {
    readonly setting: string;
    readonly bytes: number;
    readonly source: string;
    readonly defaultBytes: number;
    readonly floorBytes: number;
    readonly maximumBytes: number;
  },
  toolName: string,
  options: ExclusiveLimitOrRemediation<Omit<AnalysisErrorOptions, "cause">> &
    ResourceConstraintRecovery & { readonly requestSent?: boolean },
): AnalysisResourceConstraintError => {
  return new AnalysisResourceConstraintError(
    "tools/list",
    "transport",
    `Advertised tool ${toolName} is larger than the tools/list page budget.`,
    {
      setting: budget.setting,
      effective_bytes: budget.bytes,
      source: budget.source,
      default_bytes: budget.defaultBytes,
      floor_bytes: budget.floorBytes,
      maximum_bytes: budget.maximumBytes,
      tool_name: toolName,
    },
    options,
  );
};

export const parseFailureAnalysisError = (
  operation: string,
  path: string,
  cause: unknown,
  options?: Omit<AnalysisErrorOptions, "cause">,
): AnalysisTargetFailureError | undefined => {
  if (!(cause instanceof ParseFailureError)) return undefined;
  const { failure } = cause;
  switch (failure.kind) {
    case "limit":
      return undefined;
    case "unrecognized":
    case "unsupported":
    case "malformed":
    case "truncated":
      return new AnalysisTargetFailureError(operation, path, failure, {
        ...options,
        cause,
      });
  }
};
