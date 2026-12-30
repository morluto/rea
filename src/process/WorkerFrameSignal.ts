import { addAbortListener } from "node:events";
import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import type { ProviderProcessSupervisor } from "./ProviderProcess.js";

type FrameOutcome = "frame" | "failure";

export class WorkerFrameSignal {
  readonly #waiters = new Set<(outcome: FrameOutcome) => void>();

  wake(outcome: FrameOutcome): void {
    for (const wake of this.#waiters) wake(outcome);
  }

  clear(): void {
    this.wake("failure");
  }

  wait(signal: AbortSignal): Promise<FrameOutcome | "interrupted"> {
    if (signal.aborted) return Promise.resolve("interrupted");
    return new Promise((resolve) => {
      const settle = (outcome: FrameOutcome | "interrupted"): void => {
        this.#waiters.delete(settle);
        listener[Symbol.dispose]();
        resolve(outcome);
      };
      const onAbort = () => settle("interrupted");
      this.#waiters.add(settle);
      const listener = addAbortListener(signal, onAbort);
    });
  }

  async readAfterExit<Frame>(
    supervisor: Pick<ProviderProcessSupervisor, "waitForOutputClose">,
    signal: AbortSignal,
    takeFrame: () => Frame | undefined,
  ): Promise<
    | { readonly kind: "frame"; readonly frame: Frame }
    | { readonly kind: "retry" | "failure" | "closed" | "interrupted" }
  > {
    const buffered = takeFrame();
    if (buffered !== undefined) return { kind: "frame", frame: buffered };
    const outcome = await this.waitForOutputClose(supervisor, signal);
    const frame = takeFrame();
    if (frame !== undefined) return { kind: "frame", frame };
    return { kind: outcome === "frame" ? "retry" : outcome };
  }

  async waitForOutputClose(
    supervisor: Pick<ProviderProcessSupervisor, "waitForOutputClose">,
    signal: AbortSignal,
  ): Promise<FrameOutcome | "closed" | "interrupted"> {
    const outputCloseController = new AbortController();
    const interruptOutputClose = () =>
      outputCloseController.abort(signal.reason);
    const listener = signal.aborted
      ? undefined
      : addAbortListener(signal, interruptOutputClose);
    if (signal.aborted) interruptOutputClose();
    try {
      const frameAvailable = this.wait(outputCloseController.signal);
      const outputClose = supervisor
        .waitForOutputClose(undefined, outputCloseController.signal)
        .then((closed): "closed" | "interrupted" =>
          closed ? "closed" : "interrupted",
        );
      return await Promise.race([frameAvailable, outputClose]);
    } finally {
      outputCloseController.abort(OwnerCancellation.noLongerNeeded);
      listener?.[Symbol.dispose]();
    }
  }
}
