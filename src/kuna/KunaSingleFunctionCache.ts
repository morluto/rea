import {
  isAborted,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { addAbortListener } from "node:events";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";

export const KUNA_EXPORT_READY = Symbol("kuna-export-ready");

export type KunaSingleFunctionOutcome =
  | Result<string, AnalysisError>
  | typeof KUNA_EXPORT_READY;

interface SingleFunctionRun {
  readonly outcome: Promise<KunaSingleFunctionOutcome>;
  readonly controller: AbortController;
  waiters: number;
}

const SINGLE_FUNCTION_TEXT_CACHE_BYTES = 16 * 1024 * 1024;
const SINGLE_FUNCTION_TEXT_ENTRY_BYTES = 256;

interface SingleFunctionText {
  readonly text: string;
  readonly bytes: number;
}

export class KunaSingleFunctionCache {
  readonly #runs = new Map<string, SingleFunctionRun>();
  readonly #texts = new Map<string, SingleFunctionText>();
  #textBytes = 0;

  constructor(
    private readonly sessionSignal: AbortSignal,
    private readonly canKeep: () => boolean,
    private readonly own: <T>(work: Promise<T>) => Promise<T>,
    private readonly classifyFailure: (
      operation: string,
      cause: unknown,
    ) => AnalysisError,
  ) {}

  join(
    operation: string,
    address: string,
    signal: AbortSignal | undefined,
    start: (runSignal: AbortSignal) => Promise<KunaSingleFunctionOutcome>,
  ): Promise<KunaSingleFunctionOutcome> {
    if (isAborted(signal))
      return Promise.resolve(err(cancelledBy(operation, signal)));
    const kept = this.#texts.get(address);
    if (kept !== undefined) {
      this.#texts.delete(address);
      this.#texts.set(address, kept);
      return Promise.resolve(ok(kept.text));
    }
    let run = this.#runs.get(address);
    if (run === undefined) {
      const controller = new AbortController();
      const created: SingleFunctionRun = {
        controller,
        waiters: 0,
        outcome: this.own(
          start(AbortSignal.any([this.sessionSignal, controller.signal])).catch(
            (cause: unknown) => err(this.classifyFailure(operation, cause)),
          ),
        ),
      };
      this.#runs.set(address, created);
      void created.outcome.then((outcome) => {
        if (this.#runs.get(address) !== created) return;
        this.#runs.delete(address);
        if (outcome !== KUNA_EXPORT_READY && outcome.ok)
          this.#keep(address, outcome.value);
      });
      run = created;
    }
    const shared = run;
    shared.waiters += 1;
    return new Promise((resolve) => {
      let waiting = true;
      const leave = () => {
        waiting = false;
        shared.waiters -= 1;
      };
      const onAbort = () => {
        if (!waiting) return;
        leave();
        if (shared.waiters > 0) {
          resolve(err(cancelledBy(operation, carriedReason(signal?.reason))));
          return;
        }
        if (this.#runs.get(address) === shared) this.#runs.delete(address);
        shared.controller.abort(signal?.reason);
      };
      const listener =
        signal === undefined ? undefined : addAbortListener(signal, onAbort);
      void shared.outcome.then((outcome) => {
        listener?.[Symbol.dispose]();
        if (waiting) leave();
        else if (outcome !== KUNA_EXPORT_READY && outcome.ok && signal) {
          resolve(err(cancelledBy(operation, signal)));
          return;
        }
        resolve(outcome);
      });
    });
  }

  clear(): void {
    this.#texts.clear();
    this.#textBytes = 0;
  }

  #keep(address: string, text: string): void {
    if (!this.canKeep()) return;
    const bytes = Buffer.byteLength(text) + SINGLE_FUNCTION_TEXT_ENTRY_BYTES;
    if (bytes > SINGLE_FUNCTION_TEXT_CACHE_BYTES) return;
    this.#texts.set(address, { text, bytes });
    this.#textBytes += bytes;
    while (this.#textBytes > SINGLE_FUNCTION_TEXT_CACHE_BYTES) {
      const oldest = this.#texts.entries().next().value;
      if (oldest === undefined) break;
      this.#texts.delete(oldest[0]);
      this.#textBytes -= oldest[1].bytes;
    }
  }
}
