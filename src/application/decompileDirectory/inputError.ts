import { AnalysisInputError } from "../../domain/analysisErrorCore.js";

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
