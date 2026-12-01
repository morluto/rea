import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import type { Result } from "../../domain/result.js";
import type {
  AnalysisExecution,
  ExecutionOptions,
  RetainedResourceScope,
} from "../AnalysisProvider.js";

/** Inspect a caller-selected artifact without using the active session target. */
export type InspectArtifactPath = (
  path: string,
  parameters: Readonly<Record<string, JsonValue>>,
  options?: ExecutionOptions,
  retained?: RetainedResourceScope,
) => Promise<Result<AnalysisExecution, AnalysisError>>;
