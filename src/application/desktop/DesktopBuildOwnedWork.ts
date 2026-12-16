import { ArtifactResourceScope } from "../../resources/index.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  cancelledBy,
  OwnerCancellation,
} from "../../domain/analysisErrorCore.js";
import { err, type Result } from "../../domain/result.js";
import type { ProviderProcessSupervisor } from "../../process/ProviderProcess.js";

/** Work in progress REA must stop and await when it closes its build computers. */
interface Pending {
  readonly settled: Promise<unknown>;
  readonly stop: AbortController;
}

/** A helper process whose cleanup failed, kept so closing can retry it. */
type RetainedOwner = Pick<ProviderProcessSupervisor, "stop" | "dispose">;

/** Long work the build tools own, such as a computer's start or a measure's solves, which closing stops and awaits. */
export class DesktopBuildOwnedWork {
  readonly resources = new ArtifactResourceScope();
  readonly #pending = new Set<Pending>();
  readonly #retained = new Set<RetainedOwner>();
  #closed = false;

  /** Run work that closing stops, refused once closing has begun. */
  async run<Value>(
    operation: string,
    signal: AbortSignal,
    work: (stopping: AbortSignal) => Promise<Result<Value, AnalysisError>>,
  ): Promise<Result<Value, AnalysisError>> {
    if (this.#closed)
      return err(cancelledBy(operation, OwnerCancellation.ownerClosed));
    const stop = new AbortController();
    const stopping = AbortSignal.any([signal, stop.signal]);
    const settled = Promise.resolve().then(() => work(stopping));
    const pending = { settled, stop };
    this.#pending.add(pending);
    try {
      return await settled;
    } finally {
      this.#pending.delete(pending);
    }
  }

  /** Keep a helper whose cleanup could not be confirmed, for closing to retry. */
  retain(owner: RetainedOwner): void {
    this.#retained.add(owner);
  }

  /** Refuse new work, stop what runs and wait for it, then retry kept cleanups; an error for each still failing. */
  async close(): Promise<Error[]> {
    this.#closed = true;
    const pending = [...this.#pending];
    for (const work of pending) work.stop.abort(OwnerCancellation.ownerClosed);
    await Promise.allSettled(pending.map((work) => work.settled));
    const failures: Error[] = [];
    try {
      await this.resources.retryCleanup();
    } catch (cause) {
      failures.push(cause instanceof Error ? cause : new Error(String(cause)));
    }
    for (const owner of this.#retained) {
      try {
        const stopped = await owner.stop();
        if (stopped.status === "incomplete") {
          failures.push(new Error(stopped.reason));
          continue;
        }
        owner.dispose();
        this.#retained.delete(owner);
      } catch (cause: unknown) {
        failures.push(
          cause instanceof Error ? cause : new Error(String(cause)),
        );
      }
    }
    return failures;
  }
}
