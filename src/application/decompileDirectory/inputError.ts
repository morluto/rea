import { AnalysisInputError } from "../../domain/analysisErrorCore.js";

/**
 * Caller-facing rejection for one decompile-directory argument. With a next
 * step, the argument conforms to the input contract and the refusal is about
 * the selected directory's state, so it names its own recovery.
 */
export const decompileInputError = (
  path: string,
  message: string,
  nextStep?: string,
): AnalysisInputError =>
  new AnalysisInputError(
    "decompile_all",
    nextStep === undefined
      ? { userMessage: message }
      : {
          userMessage: message,
          remediationAction: nextStep,
          conformsToInputContract: true,
        },
    [{ path: [path], reason: "invalid_value", message }],
  );
