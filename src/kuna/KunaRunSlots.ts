import { addAbortListener } from "node:events";
import { availableParallelism } from "node:os";

import { Budget } from "../domain/budget.js";

export type KunaRunRelease = () => void;

export class KunaRunSlots {
  readonly #slots: Budget;
  readonly #waiting: (() => boolean)[] = [];

  constructor(capacity: number) {
    this.#slots = new Budget(Math.max(1, capacity));
  }

  static forHost(jobs: number): KunaRunSlots {
    return new KunaRunSlots(availableParallelism() - jobs);
  }

  acquire(signal: AbortSignal): Promise<KunaRunRelease | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    if (this.#slots.tryCharge(1)) return Promise.resolve(this.#release());
    return new Promise((resolve) => {
      const grant = () => {
        listener[Symbol.dispose]();
        if (signal.aborted) {
          resolve(undefined);
          return false;
        }
        resolve(this.#release());
        return true;
      };
      const onAbort = () => {
        const index = this.#waiting.indexOf(grant);
        if (index !== -1) this.#waiting.splice(index, 1);
        resolve(undefined);
      };
      const listener = addAbortListener(signal, onAbort);
      this.#waiting.push(grant);
    });
  }

  #release(): KunaRunRelease {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.#waiting.length > 0) {
        if (this.#waiting.shift()!()) return;
      }
      this.#slots.refund(1);
    };
  }
}
