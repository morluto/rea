import { spawn } from "node:child_process";

import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { BoundedOutputExcerpt } from "./BoundedOutputExcerpt.js";
import { launcherFailureOf } from "./launchFailure.js";

const STOP_GRACE_MS = 5_000;

export interface BoundedCommandOutput {
  readonly exitCode: string | number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
  /** Present only when the completion window stopped the process. */
  readonly stopped?: "timeout";
}

/**
 * Drain both streams while retaining bounded head and tail evidence.
 *
 * `timeoutMs` stops the process group when it elapses. `0` and omission wait
 * for the process to exit. `signal` is not a stop: the caller decides what an
 * abort means after the process has exited.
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
  const timeoutMs = options.timeoutMs;
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)
  )
    throw new RangeError("timeoutMs must be a nonnegative safe integer");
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
    let deadline: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const signalFamily = (signalName: NodeJS.Signals): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const pid = child.pid;
      if (HOST_PLATFORM.platform !== "win32" && pid !== undefined)
        try {
          process.kill(-pid, signalName);
          return;
        } catch {
          // The leader left its group; it is still the direct child.
        }
      child.kill(signalName);
    };
    const stop = (): void => {
      if (stopped !== undefined) return;
      stopped = "timeout";
      signalFamily("SIGTERM");
      grace = setTimeout(() => signalFamily("SIGKILL"), STOP_GRACE_MS);
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnError = error;
    });
    child.on("close", (code, signal) => {
      clearTimeout(deadline);
      clearTimeout(grace);
      resolve({
        exitCode: spawnError?.code ?? code ?? signal,
        stdout: stdout.text,
        stderr: stderr.text,
        outputTruncated: stdout.truncated || stderr.truncated,
        ...(stopped === undefined ? {} : { stopped }),
      });
    });
    if (timeoutMs !== undefined && timeoutMs > 0)
      deadline = setTimeout(stop, timeoutMs);
  });
};
