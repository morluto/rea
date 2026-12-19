import { isAborted } from "../domain/analysisErrorCore.js";
import { AbortedWait, waitForAbortable } from "../process/AbortablePromise.js";
import { SharedStartupAttempt } from "../process/SharedStartupAttempt.js";

export class MachoEncryptionObservation {
  #limitations: readonly string[] | undefined;
  #read: SharedStartupAttempt<readonly string[]> | undefined;

  constructor(
    private readonly read: (signal: AbortSignal) => Promise<readonly string[]>,
  ) {}

  get limitations(): readonly string[] | undefined {
    return this.#limitations;
  }

  async observe(
    signal?: AbortSignal,
  ): Promise<readonly string[] | AbortedWait> {
    while (this.#limitations === undefined) {
      const current = this.#read ?? this.#start();
      if (isAborted(current.signal)) {
        const drained = await waitForAbortable(
          current.promise.then(
            () => undefined,
            () => undefined,
          ),
          signal,
        );
        if (drained instanceof AbortedWait) return drained;
        if (this.#read === current) this.#read = undefined;
        continue;
      }
      const waited = await current.wait(signal);
      if (waited.status === "completed") return waited.value;
      return new AbortedWait(
        waited.status === "cancelled" ? waited.reason : signal?.reason,
      );
    }
    return this.#limitations;
  }

  #start(): SharedStartupAttempt<readonly string[]> {
    const attempt = new SharedStartupAttempt((signal) => this.read(signal));
    this.#read = attempt;
    void attempt.promise.then(
      (limitations) => {
        this.#limitations ??= limitations;
        if (this.#read === attempt) this.#read = undefined;
      },
      () => {
        if (this.#read === attempt) this.#read = undefined;
      },
    );
    return attempt;
  }
}
