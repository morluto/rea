import { spawn } from "node:child_process";

import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { BoundedOutputExcerpt } from "./BoundedOutputExcerpt.js";
import { launcherFailureOf } from "./launchFailure.js";

const STOP_GRACE_MS = 5_000;
/** Let a destroyed pipe emit close before the helper resolves on its own. */
const PIPE_SETTLE_MS = 250;

const acceptedTimeout = (timeoutMs: number | undefined): number | undefined => {
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 0 ||
      timeoutMs > MAX_NODE_TIMER_DELAY_MS)
  )
    throw new RangeError(
      `timeoutMs must be a nonnegative safe integer no greater than ${MAX_NODE_TIMER_DELAY_MS}`,
    );
  return timeoutMs;
};

export interface BoundedCommandOutput {
  readonly exitCode: string | number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
  /** Present only when the completion window stopped the process. */
  readonly stopped?: "timeout";
  /**
   * Whether a stop signal reached the process. Present only with `stopped`.
   * False means the process may still be running.
   */
  readonly signalDelivered?: boolean;
}

/**
 * Drain both streams while retaining bounded head and tail evidence.
 *
 * `timeoutMs` stops the process group when it elapses. `0` and omission wait
 * for the process to exit. A delay above Node's timer maximum is refused,
 * because Node would schedule it as 1 ms. `signal` is not a stop: the caller
 * decides what an abort means after the process has exited.
 */
export const execFileBoundedOutput = (
  executable: string,
  args: readonly string[],
  options: {
    readonly env: Readonly<NodeJS.ProcessEnv>;
    readonly limit: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<BoundedCommandOutput> => {
  const timeoutMs = acceptedTimeout(options.timeoutMs);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(executable, [...args], {
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        // POSIX detach starts a new session so the command leads a process
        // group. Windows detach would only open a console.
        detached: HOST_PLATFORM.platform !== "win32",
      });
    } catch (cause) {
      const code = launcherFailureOf(cause)?.code;
      if (code === undefined) throw cause;
      resolve({
        exitCode: code,
        stdout: "",
        stderr: "",
        outputTruncated: false,
      });
      return;
    }
    const stdout = new BoundedOutputExcerpt(options.limit);
    const stderr = new BoundedOutputExcerpt(options.limit);
    child.stdout.on("data", (chunk: Buffer) => stdout.append(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.append(chunk));
    let spawnError: NodeJS.ErrnoException | undefined;
    let stopped: "timeout" | undefined;
    let signalDelivered = false;
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    let abandon: NodeJS.Timeout | undefined;
    const finish = (exitCode: string | number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      clearTimeout(abandon);
      resolve({
        exitCode,
        stdout: stdout.text,
        stderr: stderr.text,
        outputTruncated: stdout.truncated || stderr.truncated,
        ...(stopped === undefined ? {} : { stopped, signalDelivered }),
      });
    };
    // Node sets exitCode when it reaps the leader. After that the pid can be
    // reused, so it must not be signalled. A descendant can still hold the
    // pipes; the grace timer settles that wait without another group signal.
    const signalFamily = (signalName: NodeJS.Signals): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const pid = child.pid;
      if (HOST_PLATFORM.platform !== "win32" && pid !== undefined)
        try {
          process.kill(-pid, signalName);
          signalDelivered = true;
          return;
        } catch {
          // The leader left its group; it is still the direct child.
        }
      try {
        if (child.kill(signalName)) signalDelivered = true;
      } catch {
        // A privileged child can refuse the signal. Waiting still has to end.
      }
    };
    const stop = (): void => {
      if (stopped !== undefined) return;
      stopped = "timeout";
      signalFamily("SIGTERM");
      grace = setTimeout(() => {
        signalFamily("SIGKILL");
        abandon = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          finish(child.exitCode ?? child.signalCode ?? null);
        }, PIPE_SETTLE_MS);
      }, STOP_GRACE_MS);
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnError = error;
    });
    child.on("close", (code, signal) => {
      finish(spawnError?.code ?? code ?? signal);
    });
    if (timeoutMs !== undefined && timeoutMs > 0)
      deadline = setTimeout(stop, timeoutMs);
  });
};
