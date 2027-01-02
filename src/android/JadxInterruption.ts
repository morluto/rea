import { isAborted } from "../domain/analysisErrorCore.js";

export class JadxInterruption extends Error {
  constructor(readonly reason: unknown) {
    super("Android operation interrupted", { cause: reason });
    this.name = "AbortError";
  }
}

export const throwIfJadxInterrupted = (signal?: AbortSignal): void => {
  if (isAborted(signal)) throw new JadxInterruption(signal.reason);
};
