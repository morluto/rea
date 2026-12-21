export type ScenarioActionStop = "failed" | "cancelled";

export const notExecutedActionError = (stoppedBy: ScenarioActionStop): string =>
  stoppedBy === "failed"
    ? "not executed after an earlier action failure"
    : "not executed after scenario request cancellation";
