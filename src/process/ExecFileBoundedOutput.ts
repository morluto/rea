import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { BoundedOutputExcerpt } from "./BoundedOutputExcerpt.js";
import { launcherFailureOf } from "./launchFailure.js";
import { parseLinuxProcessStat } from "./LinuxProcessStat.js";

const STOP_GRACE_MS = 5_000;
/** Let a destroyed pipe emit close before the helper resolves on its own. */
const PIPE_SETTLE_MS = 250;
/** A package transaction does not approach this many live processes. */
const MAX_TRACKED_PROCESSES = 256;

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

interface TrackedProcess {
  readonly pid: number;
  readonly startTime: string;
}

const readLinuxProcessStart = (pid: number): string | undefined => {
  try {
    return parseLinuxProcessStat(readFileSync(`/proc/${pid}/stat`, "utf8"))
      ?.startTime;
  } catch {
    return undefined;
  }
};

/** Direct children of every thread. The leader's pid lists only the main thread. */
const linuxChildPids = (pid: number): readonly number[] => {
  let tasks: readonly string[];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const children = new Set<number>();
  for (const task of tasks) {
    if (!/^\d+$/u.test(task)) continue;
    let text: string;
    try {
      text = readFileSync(`/proc/${pid}/task/${task}/children`, "utf8");
    } catch {
      continue;
    }
    for (const value of text.trim().split(/\s+/u)) {
      if (!/^\d+$/u.test(value)) continue;
      const child = Number(value);
      if (Number.isSafeInteger(child) && child > 0) children.add(child);
    }
  }
  return [...children];
};

/**
 * The live Linux tree, captured while the leader still exists. Later signals
 * use these start times so a reused pid is not signalled.
 */
const trackedLinuxTree = (leaderPid: number): readonly TrackedProcess[] => {
  const tracked: TrackedProcess[] = [];
  const seen = new Set<number>();
  const visit = (pid: number): void => {
    if (seen.has(pid) || tracked.length >= MAX_TRACKED_PROCESSES) return;
    seen.add(pid);
    const startTime = readLinuxProcessStart(pid);
    if (startTime === undefined) return;
    tracked.push({ pid, startTime });
    for (const child of linuxChildPids(pid)) visit(child);
  };
  visit(leaderPid);
  return tracked;
};

const sameLinuxProcess = (member: TrackedProcess): boolean =>
  readLinuxProcessStart(member.pid) === member.startTime;

/**
 * SIGKILL every member that still has its captured start time.
 * `refused` means at least one matching process could not be signalled.
 */
const killTrackedProcesses = (
  tracked: readonly TrackedProcess[],
): "stopped" | "refused" | "gone" => {
  let killed = false;
  let refused = false;
  for (const member of tracked) {
    if (!sameLinuxProcess(member)) continue;
    try {
      process.kill(member.pid, "SIGKILL");
      killed = true;
    } catch {
      refused = true;
    }
  }
  if (refused) return "refused";
  return killed ? "stopped" : "gone";
};

const leaderHasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

/** Signal the group while its leader is unreaped, then the leader itself. */
const signalLeader = (
  child: ChildProcess,
  signalName: NodeJS.Signals,
): boolean => {
  if (leaderHasExited(child)) return false;
  const pid = child.pid;
  if (HOST_PLATFORM.platform !== "win32" && pid !== undefined)
    try {
      process.kill(-pid, signalName);
      return true;
    } catch {
      // The leader left its group. It is still the direct child.
    }
  try {
    // EPERM is emitted as an error event and returns false. EINVAL throws.
    return child.kill(signalName);
  } catch {
    return false;
  }
};

const armBoundedStop = (
  child: ChildProcess,
  timeoutMs: number | undefined,
  resolve: (
    exitCode: string | number | null,
    stopped: "timeout" | undefined,
    signalDelivered: boolean,
  ) => void,
): { readonly finish: (exitCode: string | number | null) => void } => {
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
    resolve(exitCode, stopped, signalDelivered);
  };
  const releasePipes = (): void => {
    abandon = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish(child.exitCode ?? child.signalCode ?? null);
    }, PIPE_SETTLE_MS);
  };
  const stop = (): void => {
    if (stopped !== undefined) return;
    // The command already finished. Draining output is not a timeout stop,
    // and the leader pid must not be signalled after it can be reused.
    if (leaderHasExited(child)) {
      releasePipes();
      return;
    }
    stopped = "timeout";
    const tracked =
      HOST_PLATFORM.platform === "linux" && child.pid !== undefined
        ? trackedLinuxTree(child.pid)
        : [];
    if (signalLeader(child, "SIGTERM")) signalDelivered = true;
    grace = setTimeout(() => {
      if (tracked.length > 0) {
        const outcome = killTrackedProcesses(tracked);
        if (outcome === "refused") signalDelivered = false;
        else if (outcome === "stopped") signalDelivered = true;
      } else if (signalLeader(child, "SIGKILL")) signalDelivered = true;
      releasePipes();
    }, STOP_GRACE_MS);
  };
  if (timeoutMs !== undefined && timeoutMs > 0)
    deadline = setTimeout(stop, timeoutMs);
  return { finish };
};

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
    const stop = armBoundedStop(
      child,
      timeoutMs,
      (exitCode, stopped, signalDelivered) => {
        resolve({
          exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          outputTruncated: stdout.truncated || stderr.truncated,
          ...(stopped === undefined ? {} : { stopped, signalDelivered }),
        });
      },
    );
    // child.kill() emits EPERM. That is a refused stop, not a launch failure.
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.syscall !== "kill") spawnError = error;
    });
    child.on("close", (code, signal) => {
      stop.finish(spawnError?.code ?? code ?? signal);
    });
  });
};
