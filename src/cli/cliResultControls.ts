import { AsyncLocalStorage } from "node:async_hooks";

export type CliResultControls = Readonly<Record<string, string>>;

interface ControlsContext {
  collect?: () => CliResultControls;
  delivered?: unknown;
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

export const recordCliDeliveredEvidence = (evidence: unknown): void => {
  const context = invocation.getStore();
  if (context !== undefined) context.delivered = evidence;
};

export const cliDeliveredEvidence = (): unknown =>
  invocation.getStore()?.delivered;

export const cliResultControls = (): CliResultControls | undefined => {
  const controls = invocation.getStore()?.collect?.();
  return controls === undefined || Object.keys(controls).length === 0
    ? undefined
    : controls;
};
