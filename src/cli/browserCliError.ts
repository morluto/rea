import { cliFailureOutcome } from "../cliLogging.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";

export const browserCliError = (error: AnalysisError) =>
  cliFailureOutcome(error, "Browser observation failed");
