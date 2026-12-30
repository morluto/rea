import { AsyncLocalStorage } from "node:async_hooks";

import type { CliOutcome } from "../cliLogging.js";
import type { Evidence } from "../domain/evidence.js";
import { isRecord } from "../kernel/isRecord.js";

export type CliResultControls = Readonly<Record<string, string>>;

interface ControlsContext {
  collect?: () => CliResultControls;
  delivered?: Evidence;
}
const invocation = new AsyncLocalStorage<ControlsContext>();

export const withCliResultControls = <Value>(run: () => Value): Value =>
  invocation.run({}, run);

export const recordCliResultControls = (
  collect: () => CliResultControls,
): void => {
  const context = invocation.getStore();
  if (context !== undefined) context.collect = collect;
};

export const recordCliDeliveredEvidence = (evidence: Evidence): void => {
  const context = invocation.getStore();
  if (context !== undefined) context.delivered = evidence;
};

export const cliControlSource = (
  outcome: CliOutcome,
  operation: string,
): unknown => {
  const delivered = invocation.getStore()?.delivered;
  if (delivered !== undefined) return delivered;
  if (outcome.failure?.kind !== "analysis") return outcome.value;
  const partial = outcome.failure.projection.details?.partial_observation;
  return isRecord(partial) && partial.operation === operation
    ? partial
    : undefined;
};

export const cliResultControls = (): CliResultControls | undefined => {
  const controls = invocation.getStore()?.collect?.();
  return controls === undefined || Object.keys(controls).length === 0
    ? undefined
    : controls;
};
