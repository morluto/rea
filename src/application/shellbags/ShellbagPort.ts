import type { ExecutionOptions } from "../AnalysisProvider.js";
import type { AnalysisExecution } from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";
import type { InspectShellbagsInput } from "../../domain/shellbags/shellbags.js";

export interface ShellbagPort {
  inspect(
    input: InspectShellbagsInput,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>>;
  close?: () => Promise<void>;
}
