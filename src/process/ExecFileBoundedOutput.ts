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
  /**
   * True when the retained text is not the complete stream. The byte limit
   * and a pipe destroyed before it ended both set this.
   */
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

const readLinuxProcess = (
  pid: number,
): ReturnType<typeof parseLinuxProcessStat> => {
  try {
    return parseLinuxProcessStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
};

const killErrno = (cause: unknown): string | undefined =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  typeof cause.code === "string"
    ? cause.code
    : undefined;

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
const trackedLinuxTree = (
  leaderPid: number,
): {
  readonly members: readonly TrackedProcess[];
  readonly capped: boolean;
} => {
  const tracked: TrackedProcess[] = [];
  const seen = new Set<number>();
  let capped = false;
  const visit = (pid: number): void => {
    if (seen.has(pid)) return;
    if (tracked.length >= MAX_TRACKED_PROCESSES) {
      capped = true;
      return;
    }
    seen.add(pid);
    const startTime = readLinuxProcess(pid)?.startTime;
    if (startTime === undefined) return;
    tracked.push({ pid, startTime });
    for (const child of linuxChildPids(pid)) visit(child);
  };
  visit(leaderPid);
  return { members: tracked, capped };
};

const sameLinuxProcess = (member: TrackedProcess): boolean =>
  readLinuxProcess(member.pid)?.startTime === member.startTime;

type StopOutcome = "stopped" | "refused" | "gone";

const combineStop = (left: StopOutcome, right: StopOutcome): StopOutcome => {
  if (left === "refused" || right === "refused") return "refused";
  if (left === "stopped" || right === "stopped") return "stopped";
  return "gone";
};

/** A process that disappeared between the identity check and the signal is gone. */
const killPid = (pid: number, signalName: NodeJS.Signals): StopOutcome => {
  try {
    process.kill(pid, signalName);
    return "stopped";
  } catch (cause) {
    return killErrno(cause) === "ESRCH" ? "gone" : "refused";
  }
};

/**
 * SIGKILL every member that still has its captured start time.
 * `refused` means at least one matching process could not be signalled.
 */
const killTrackedProcesses = (
  tracked: readonly TrackedProcess[],
): StopOutcome => {
  let outcome: StopOutcome = "gone";
  for (const member of tracked) {
    if (!sameLinuxProcess(member)) continue;
    outcome = combineStop(outcome, killPid(member.pid, "SIGKILL"));
  }
  return outcome;
};

/**
 * Children of processes that are still the captured identity. New children
 * keep the start time read on this pass.
 */
const livingDescendants = (
  tracked: readonly TrackedProcess[],
): { readonly members: TrackedProcess[]; readonly capped: boolean } => {
  const members = [...tracked];
  const seen = new Set(tracked.map((member) => member.pid));
  let capped = false;
  const visit = (pid: number): void => {
    for (const child of linuxChildPids(pid)) {
      if (seen.has(child)) continue;
      if (members.length >= MAX_TRACKED_PROCESSES) {
        capped = true;
        return;
      }
      seen.add(child);
      const startTime = readLinuxProcess(child)?.startTime;
      if (startTime === undefined) continue;
      members.push({ pid: child, startTime });
      visit(child);
    }
  };
  for (const member of tracked) if (sameLinuxProcess(member)) visit(member.pid);
  return { members, capped };
};

/** Other members of this process group. The leader pid is already tracked. */
const linuxGroupMembers = (
  leaderPid: number,
  seen: ReadonlySet<number>,
): { readonly members: TrackedProcess[]; readonly capped: boolean } => {
  let entries: readonly string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return { members: [], capped: false };
  }
  const members: TrackedProcess[] = [];
  let capped = false;
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (seen.has(pid)) continue;
    const stat = readLinuxProcess(pid);
    if (stat === undefined || stat.processGroupId !== leaderPid) continue;
    if (seen.size + members.length >= MAX_TRACKED_PROCESSES) {
      capped = true;
      break;
    }
    members.push({ pid, startTime: stat.startTime });
  }
  return { members, capped };
};

/**
 * Stop the original tree, descendants born during the grace period, and
 * processes that remain in the leader's group. The group signal is sent
 * only while the leader's start time still matches. Every other signal
 * checks the start time again so a reused pid is left alone.
 */
const stopLinuxTree = (
  leaderPid: number,
  tracked: readonly TrackedProcess[],
): StopOutcome => {
  const leader = tracked.find((member) => member.pid === leaderPid);
  let outcome: StopOutcome =
    leader !== undefined && sameLinuxProcess(leader)
      ? killPid(-leaderPid, "SIGKILL")
      : "gone";
  const killDiscovered = (
    current: readonly TrackedProcess[],
  ): {
    readonly outcome: StopOutcome;
    readonly members: readonly TrackedProcess[];
  } => {
    const descendants = livingDescendants(current);
    const seen = new Set(descendants.members.map((member) => member.pid));
    const group = linuxGroupMembers(leaderPid, seen);
    const members = [...descendants.members, ...group.members];
    const killed = killTrackedProcesses(members);
    return {
      outcome: descendants.capped || group.capped ? "refused" : killed,
      members,
    };
  };
  const first = killDiscovered(tracked);
  const second = killDiscovered(first.members);
  outcome = combineStop(outcome, first.outcome);
  return combineStop(outcome, second.outcome);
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

const streamOpen = (stream: NodeJS.ReadableStream | null): boolean =>
  stream !== null &&
  "readableEnded" in stream &&
  stream.readableEnded !== true &&
  "destroyed" in stream &&
  stream.destroyed !== true;

const armBoundedStop = (
  child: ChildProcess,
  timeoutMs: number | undefined,
  resolve: (
    exitCode: string | number | null,
    stopped: "timeout" | undefined,
    signalDelivered: boolean,
    outputAbandoned: boolean,
  ) => void,
): { readonly finish: (exitCode: string | number | null) => void } => {
  let stopped: "timeout" | undefined;
  let signalDelivered = false;
  let outputAbandoned = false;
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
    resolve(exitCode, stopped, signalDelivered, outputAbandoned);
  };
  const releasePipes = (): void => {
    abandon = setTimeout(() => {
      // Destroying an open pipe drops bytes that were not read. The result
      // has to say the excerpt is incomplete, including when the leader
      // already exited and a descendant still holds the pipe.
      if (streamOpen(child.stdout) || streamOpen(child.stderr))
        outputAbandoned = true;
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
        : { members: [], capped: false };
    if (signalLeader(child, "SIGTERM")) signalDelivered = true;
    grace = setTimeout(() => {
      if (tracked.members.length > 0 && child.pid !== undefined) {
        const outcome = tracked.capped
          ? "refused"
          : stopLinuxTree(child.pid, tracked.members);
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
      (exitCode, stopped, signalDelivered, outputAbandoned) => {
        resolve({
          exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          outputTruncated:
            stdout.truncated || stderr.truncated || outputAbandoned,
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
