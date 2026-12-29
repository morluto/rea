import { cancelledBy, isAborted } from "../domain/analysisErrorCore.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import type { CdpConnection } from "./CdpConnection.js";
import type { CdpCaptureCompleteness } from "./CdpCaptureCompleteness.js";
import { sourceExcluded, sourceResult } from "./CdpCaptureValues.js";
import {
  CDP_SCRIPT_SOURCE_BYTES_OMISSION_REASON,
  cdpScriptSourceDeadlineOmissionReason,
  type CdpScriptSourceBudget,
} from "./CdpScriptSourceBudget.js";

export const capturePassiveCdpScriptSource = async (input: {
  readonly connection: CdpConnection;
  readonly sessionId: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly operation: BrowserObservationOperation;
  readonly scriptId: string;
  readonly sourceBudget: CdpScriptSourceBudget;
  readonly completeness: CdpCaptureCompleteness;
}): Promise<
  ReturnType<typeof sourceResult> | ReturnType<typeof sourceExcluded>
> => {
  const omitForBudget = () => {
    input.completeness.exclude("script_sources", "resource_budget_exhausted");
    return sourceExcluded(
      input.sourceBudget.timedOut
        ? cdpScriptSourceDeadlineOmissionReason(
            input.sourceBudget.commandTimeoutMs,
          )
        : CDP_SCRIPT_SOURCE_BYTES_OMISSION_REASON,
    );
  };
  const throwIfCancelled = () => {
    if (isAborted(input.signal))
      throw cancelledBy(input.operation, input.signal);
  };
  throwIfCancelled();
  if (input.sourceBudget.timedOut) return omitForBudget();
  try {
    const { scriptSource: text } = await input.connection.send(
      "Debugger.getScriptSource",
      { scriptId: input.scriptId },
      input.sessionId,
      input.sourceBudget.signal,
    );
    throwIfCancelled();
    if (input.sourceBudget.timedOut || !input.sourceBudget.admit(text))
      return omitForBudget();
    return sourceResult(text);
  } catch (cause: unknown) {
    throwIfCancelled();
    if (input.sourceBudget.deadlineFailed(cause)) return omitForBudget();
    throw cause;
  }
};
