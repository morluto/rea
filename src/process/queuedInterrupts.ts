import { setImmediate } from "node:timers/promises";

export const dispatchQueuedInterrupts = async (): Promise<void> => {
  await setImmediate();
  await setImmediate();
};
