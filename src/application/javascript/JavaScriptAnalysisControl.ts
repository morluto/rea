import { ArtifactReaderFailure } from "../../resources/index.js";

import {
  runAnalysisSteps,
  yieldAnalysis,
} from "./JavaScriptAnalysisScheduler.js";

export const assertJavaScriptAnalysisActive = (signal?: AbortSignal): void => {
  if (signal?.aborted === true)
    throw new ArtifactReaderFailure(
      "cancelled",
      "JavaScript application analysis cancelled",
      { cause: signal.reason },
    );
};

const cancellationCheck = (signal?: AbortSignal) =>
  signal === undefined
    ? undefined
    : () => assertJavaScriptAnalysisActive(signal);

export const checkpointJavaScriptAnalysis = (
  signal?: AbortSignal,
): Promise<void> => yieldAnalysis(cancellationCheck(signal));

export const completeJavaScriptAnalysisSteps = <Value>(
  steps: Iterator<void, Value, void>,
  signal?: AbortSignal,
): Promise<Value> => runAnalysisSteps(steps, cancellationCheck(signal));
