import { addAbortListener } from "node:events";
import { availableParallelism } from "node:os";

import { Budget } from "../domain/budget.js";

/** Releases one admitted run's slot; later calls do nothing. */
export type KunaRunRelease = () => void;

/**
 * Provider-wide admission for foreground decompile and reference walks.
 *
 * A single-function decompile analyzes the whole image again; one measured
 * run held about 360 MiB resident and close to one core on a 200 KiB Mach-O.
 * Foreground walks share the cores reserved beyond an export's `--jobs` workers.
 * Requests beyond that budget wait in FIFO order. A native cleanup owner
 * keeps its slot while it cannot prove that the process stopped.
 */
export class KunaRunSlots {
  readonly #slots: Budget;
  readonly #waiting: (() => boolean)[] = [];

  constructor(capacity: number) {
    this.#slots = new Budget(Math.max(1, capacity));
  }

  /** Slots for the cores an export with `jobs` workers leaves on this host. */
  static forHost(jobs: number): KunaRunSlots {
    return new KunaRunSlots(availableParallelism() - jobs);
  }

  /** Wait for a slot; undefined when the signal aborts first. */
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
      // A waiter takes the released slot over; otherwise it is returned.
      while (this.#waiting.length > 0) {
        if (this.#waiting.shift()!()) return;
      }
      this.#slots.refund(1);
    };
  }
}
