import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import { AbortedWait, waitForAbortable } from "./AbortablePromise.js";

export type SharedStartupWait<Value> =
  | { readonly status: "completed"; readonly value: Value }
  | { readonly status: "cancelled"; readonly reason: unknown }
  | { readonly status: "stopped"; readonly value: Value };

type StartupSettlement<Value> =
  | { readonly status: "pending" }
  | { readonly status: "completed"; readonly value: Value }
  | { readonly status: "rejected" };

export class SharedStartupAttempt<Value> {
  readonly #controller = new AbortController();
  readonly promise: Promise<Value>;
  readonly #signal: AbortSignal;
  #waiters = 0;
  #settlement: StartupSettlement<Value> = { status: "pending" };

  constructor(
    start: (signal: AbortSignal) => Promise<Value>,
    ownerSignal?: AbortSignal,
  ) {
    this.#signal =
      ownerSignal === undefined
        ? this.#controller.signal
        : AbortSignal.any([ownerSignal, this.#controller.signal]);
    this.promise = start(this.#signal);
    void this.promise.then(
      (value) => {
        this.#settlement = { status: "completed", value };
      },
      () => {
        this.#settlement = { status: "rejected" };
      },
    );
  }

  get signal(): AbortSignal {
    return this.#signal;
  }

  get settled(): boolean {
    return this.#settlement.status !== "pending";
  }

  get settlement(): StartupSettlement<Value> {
    return this.#settlement;
  }

  close(): void {
    if (!this.settled)
      this.#controller.abort(OwnerCancellation.startupOwnerClosed);
  }

  async wait(signal?: AbortSignal): Promise<SharedStartupWait<Value>> {
    this.#waiters += 1;
    try {
      const waited = await waitForAbortable(this.promise, signal);
      if (!(waited instanceof AbortedWait))
        return { status: "completed", value: waited };
      if (this.#waiters > 1)
        return { status: "cancelled", reason: waited.carried };
      if (!this.settled) this.#controller.abort(waited.carried);
      return { status: "stopped", value: await this.promise };
    } finally {
      this.#waiters -= 1;
    }
  }
}
