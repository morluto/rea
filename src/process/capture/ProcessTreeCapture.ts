import { join } from "node:path";

import type { RecordProcessCaptureEvent } from "../../domain/process/processCapture.js";
import type { ProcessScenario } from "../../domain/process/processScenario.js";
import type { ProcessTreeObservation } from "../../domain/process/processTreeEvents.js";
import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
} from "../../resources/index.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import { AbortedWait, waitForAbortable } from "../AbortablePromise.js";
import {
  LinuxProcessObserver,
  type ProcessObserverUnavailable,
} from "../LinuxProcessObserver.js";
import {
  ProcessCaptureError,
  processCaptureCancelled,
} from "./ProcessCaptureError.js";
import { processTreeObservation } from "./ProcessTreeEvents.js";

export type StartProcessObserver = typeof LinuxProcessObserver.start;

export class ProcessTreeCapture {
  readonly pids: number[] = [];
  #observer: LinuxProcessObserver | undefined;
  #lease: AnalysisCleanupLease | undefined;
  #unavailable: ProcessObserverUnavailable | undefined;
  #target: { readonly pid: number; readonly startedNs: bigint } | undefined;
  #result: Promise<ProcessTreeObservation> | undefined;

  constructor(
    private readonly scenario: ProcessScenario,
    private readonly recordEvent: RecordProcessCaptureEvent,
  ) {}

  async prepare(options: {
    readonly platform: NodeJS.Platform;
    readonly temporaryRoot: string;
    readonly signal: AbortSignal | undefined;
    readonly start?: StartProcessObserver | undefined;
  }): Promise<void> {
    if (options.platform !== "linux" || HOST_PLATFORM.platform !== "linux") {
      this.#unavailable = {
        state: "unavailable",
        reason: "unsupported_host",
        detail: `REA has no process event observer for ${options.platform}.`,
      };
      return;
    }
    const starting = (options.start ?? LinuxProcessObserver.start)({
      socketPath: join(options.temporaryRoot, "observer.sock"),
    }).then((started) => {
      const { observer } = started;
      if (observer !== undefined) {
        this.#observer = observer;
        this.#lease = AnalysisCleanupLease.forCloseOwner(
          { close: () => observer.close() },
          "process_tree_observer",
        );
      }
      return started;
    });
    const started = await starting;
    if (started.state === "unavailable") {
      this.#unavailable = started;
      await this.#release();
    }
    if (options.signal?.aborted)
      throw processCaptureCancelled(options.signal.reason);
  }

  get launchObserver(): LinuxProcessObserver | undefined {
    return this.#unavailable === undefined ? this.#observer : undefined;
  }

  async attach(pid: number, signal: AbortSignal | undefined): Promise<void> {
    const observer = this.launchObserver;
    if (observer === undefined) return;
    let attached: Awaited<ReturnType<typeof observer.attach>> | AbortedWait;
    try {
      attached = await waitForAbortable(observer.attach(pid), signal);
    } catch (cause: unknown) {
      throw new ProcessCaptureError(
        `process observation failed before the target was released; the target did not run: ${errorMessage(cause)}`,
        { cause },
      );
    }
    if (attached instanceof AbortedWait)
      throw processCaptureCancelled(attached.carried);
    if (attached.state === "unavailable") this.#unavailable = attached;
  }

  async release(pid: number, signal: AbortSignal | undefined): Promise<void> {
    const observer = this.#observer;
    if (observer === undefined || this.#lease?.released === true) return;
    this.#target = { pid, startedNs: process.hrtime.bigint() };
    let released: void | AbortedWait;
    try {
      released = await waitForAbortable(observer.release(), signal);
    } catch (cause: unknown) {
      throw new ProcessCaptureError(
        `process observation failed while the target was being released; the target may not have run: ${errorMessage(cause)}`,
        { cause },
      );
    }
    if (released instanceof AbortedWait)
      throw processCaptureCancelled(released.carried);
  }

  finish(interrupted: boolean): Promise<ProcessTreeObservation> {
    return (this.#result ??= this.#collect(interrupted));
  }

  async close(): Promise<ProcessCaptureError | undefined> {
    try {
      await this.#release();
      return undefined;
    } catch (cause: unknown) {
      const reason = errorMessage(cause);
      const error = new ProcessCaptureError(reason, {
        cause,
        reason: "cleanup_incomplete",
        cleanup: { reason, resources: ["process_tree_observer"] },
      });
      if (this.#lease !== undefined)
        new AnalysisCleanupLeaseGroup(error, [this.#lease]);
      return error;
    }
  }

  get retainedLease(): AnalysisCleanupLease | undefined {
    return this.#lease?.released === false ? this.#lease : undefined;
  }

  async #release(): Promise<void> {
    await this.#lease?.release();
  }

  async #collect(interrupted: boolean): Promise<ProcessTreeObservation> {
    const target = this.#target;
    if (
      this.#unavailable === undefined &&
      this.#observer !== undefined &&
      target !== undefined
    )
      try {
        const recording = await this.#observer.stop();
        const observation = processTreeObservation(recording, {
          rootPid: target.pid,
          startedNs: target.startedNs,
          scenario: this.scenario,
          interrupted,
        });
        for (const { kind, pid } of recording.records)
          if (kind === "f") this.pids.push(pid);
        for (const { sequence } of observation.events)
          this.recordEvent("process_tree_events", sequence);
        return observation;
      } catch (cause: unknown) {
        this.#unavailable = observerFailed(cause);
      }
    const { reason, detail } =
      this.#unavailable ??
      observerFailed(new Error("the target was not released"));
    return { coverage: { state: "unavailable", reason, detail }, events: [] };
  }
}

const observerFailed = (cause: unknown): ProcessObserverUnavailable => ({
  state: "unavailable",
  reason: "observer_failed",
  detail: `the Linux process observer failed: ${errorMessage(cause)}.`,
});
