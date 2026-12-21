import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import { err, type Result } from "../../domain/result.js";
import {
  AbortedWait,
  waitForAbortable,
} from "../../process/AbortablePromise.js";

export class DesktopBuildTurns {
  #tail: Promise<void> = Promise.resolve();
  readonly #closing = new AbortController();

  async run<Value>(
    operation: string,
    signal: AbortSignal,
    work: (signal: AbortSignal) => Promise<Result<Value, AnalysisError>>,
  ): Promise<Result<Value, AnalysisError>> {
    const turn = AbortSignal.any([signal, this.#closing.signal]);
    const { previous, release } = this.#enqueue();
    if (
      (await waitForAbortable(previous, turn)) instanceof AbortedWait ||
      turn.aborted
    ) {
      void previous.then(release);
      return err(cancelledBy(operation, turn));
    }
    try {
      return await work(turn);
    } finally {
      release();
    }
  }

  async close<Value>(work: () => Promise<Value>): Promise<Value> {
    this.#closing.abort(new Error("The build computer was closed."));
    const { previous, release } = this.#enqueue();
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  #enqueue(): {
    readonly previous: Promise<void>;
    readonly release: () => void;
  } {
    const previous = this.#tail;
    let release = (): void => undefined;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { previous, release };
  }
}
