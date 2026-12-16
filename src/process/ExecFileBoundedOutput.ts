import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync, writeSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { isatty } from "node:tty";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";

import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { BoundedOutputExcerpt } from "./BoundedOutputExcerpt.js";
import { execFileOutput } from "./ExecFileOutput.js";
import { launcherFailureOf } from "./launchFailure.js";
import {
  parseLinuxProcessStat,
  type LinuxProcessStat,
} from "./LinuxProcessStat.js";

const STOP_GRACE_MS = 5_000;
/**
 * Read children on this interval after the stop signal. A handler can fork
 * and exit inside the grace period, and the child list disappears with the
 * parent.
 */
const DESCENDANT_POLL_MS = 25;
/** Let a destroyed pipe emit close before the helper resolves on its own. */
const PIPE_SETTLE_MS = 250;
/** A package transaction does not approach this many live processes. */
const MAX_TRACKED_PROCESSES = 256;

/**
 * A new session leads a process group and has no controlling terminal.
 * Package authorization stays in the caller's session so pkexec can open
 * that terminal.
 */
export const boundedCommandDetached = (
  platform: NodeJS.Platform,
  session: "inherit" | undefined,
): boolean => (session === "inherit" ? false : platform !== "win32");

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
  /**
   * The leader whose exit could not yet be confirmed after a stop.
   * Absent when that process had already exited or its PID was reused.
   */
  readonly unfinishedTransaction?: BoundedStopTransaction;
  /**
   * Descendants still in the exited leader's group when a pipe stayed open
   * until the deadline. The leader's exit status stays as it was.
   */
  readonly unfinishedDescendants?: readonly BoundedStopTransaction[];
  /**
   * True when a stop or an open pipe could not account for every process
   * that might still be in the transaction.
   */
  readonly censusIncomplete?: true;
  /**
   * The caller terminal stayed open because its close failed. The handle
   * remains owned until a later close succeeds.
   */
  readonly terminalClose?: BoundedTerminalClose;
}

/** A caller-terminal close that did not finish. */
export interface BoundedTerminalClose {
  readonly handle: OwnedFileHandle<FileHandle>;
  readonly cause: unknown;
  /**
   * Present when echo was turned off and could not be restored before the
   * handle is closed. A later retry applies this `stty -g` value first.
   */
  readonly restore?: string;
}

/** Identity of a package transaction whose exit could not yet be confirmed. */
export interface BoundedStopTransaction {
  readonly pid: number;
  readonly startTime?: string;
}

interface TrackedProcess {
  readonly pid: number;
  readonly startTime: string;
}

type LinuxProcessObservation =
  | { readonly kind: "present"; readonly stat: LinuxProcessStat }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

/**
 * ENOENT is absence, including hidepid=2. Any other read failure, and a stat
 * that does not parse, means the process may still be there.
 */
const readLinuxProcess = (pid: number): LinuxProcessObservation => {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (cause) {
    return killErrno(cause) === "ENOENT"
      ? { kind: "absent" }
      : { kind: "unreadable" };
  }
  const stat = parseLinuxProcessStat(text);
  return stat === undefined
    ? { kind: "unreadable" }
    : { kind: "present", stat };
};

/**
 * A zombie or dead task cannot read the staged archive. `exiting` still can.
 */
export const linuxTaskHasEnded = (
  lifecycle: LinuxProcessStat["lifecycle"],
): boolean => lifecycle === "zombie" || lifecycle === "dead";

/**
 * Whether the recorded transaction process is still that process.
 * A missing start time holds until the pid itself is gone or terminal.
 * A missing pid, a reused pid, and a zombie or dead task have exited.
 */
export const boundedStopLiveness = (
  transaction: BoundedStopTransaction,
): "running" | "exited" | "unreadable" => {
  const observation = readLinuxProcess(transaction.pid);
  if (observation.kind === "absent") return "exited";
  if (observation.kind === "unreadable") return "unreadable";
  if (linuxTaskHasEnded(observation.stat.lifecycle)) return "exited";
  if (
    transaction.startTime !== undefined &&
    observation.stat.startTime !== transaction.startTime
  )
    return "exited";
  return "running";
};

const killErrno = (cause: unknown): string | undefined =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  typeof cause.code === "string"
    ? cause.code
    : undefined;

interface LinuxChildren {
  readonly pids: readonly number[];
  /** True when the process is alive but its child list could not be read. */
  readonly unavailable: boolean;
}

/**
 * Direct children of every thread. The leader's pid lists only the main thread.
 * A missing child list on a process that is still alive is unavailable, not empty.
 * A process that has already exited is an empty list.
 */
const linuxChildPids = (pid: number): LinuxChildren => {
  let tasks: readonly string[];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch (cause) {
    return { pids: [], unavailable: killErrno(cause) !== "ENOENT" };
  }
  const children = new Set<number>();
  let unavailable = false;
  for (const task of tasks) {
    if (!/^\d+$/u.test(task)) continue;
    let text: string;
    try {
      text = readFileSync(`/proc/${pid}/task/${task}/children`, "utf8");
    } catch (cause) {
      if (killErrno(cause) !== "ENOENT") unavailable = true;
      else {
        try {
          // The process task directory can still exist after this thread
          // has exited. Only a present thread with no child list is unreadable.
          readdirSync(`/proc/${pid}/task/${task}`);
          unavailable = true;
        } catch {
          // That thread exited while its child list was being read.
        }
      }
      continue;
    }
    for (const value of text.trim().split(/\s+/u)) {
      if (!/^\d+$/u.test(value)) continue;
      const child = Number(value);
      if (Number.isSafeInteger(child) && child > 0) children.add(child);
    }
  }
  return { pids: [...children], unavailable };
};

/**
 * The live Linux tree, captured while the leader still exists. Later signals
 * use these start times so a reused pid is not signalled.
 */
interface TrackedTree {
  readonly members: readonly TrackedProcess[];
  readonly capped: boolean;
  readonly lineageUnknown: boolean;
}

const trackedLinuxTree = (leaderPid: number): TrackedTree => {
  const tracked: TrackedProcess[] = [];
  const seen = new Set<number>();
  let capped = false;
  let lineageUnknown = false;
  const visit = (pid: number): void => {
    if (seen.has(pid)) return;
    if (tracked.length >= MAX_TRACKED_PROCESSES) {
      capped = true;
      return;
    }
    seen.add(pid);
    const observation = readLinuxProcess(pid);
    if (observation.kind === "unreadable") {
      lineageUnknown = true;
      return;
    }
    if (observation.kind !== "present") return;
    tracked.push({ pid, startTime: observation.stat.startTime });
    const children = linuxChildPids(pid);
    if (children.unavailable) lineageUnknown = true;
    for (const child of children.pids) visit(child);
  };
  visit(leaderPid);
  return { members: tracked, capped, lineageUnknown };
};

const processIdentity = (
  member: TrackedProcess,
): "same" | "gone" | "unreadable" => {
  const observation = readLinuxProcess(member.pid);
  if (observation.kind === "unreadable") return "unreadable";
  if (observation.kind !== "present") return "gone";
  if (linuxTaskHasEnded(observation.stat.lifecycle)) return "gone";
  return observation.stat.startTime === member.startTime ? "same" : "gone";
};

/**
 * The recorded leader is still that process, or its pid is still gone.
 * An unreadable leader is not proof of either, so its group is not adopted.
 * A pid that now belongs to a different process is a new group.
 */
const originalLinuxGroup = (
  leader: TrackedProcess | undefined,
): "original" | "foreign" | "unreadable" => {
  if (leader === undefined) return "foreign";
  const observation = readLinuxProcess(leader.pid);
  if (observation.kind === "unreadable") return "unreadable";
  if (observation.kind === "absent") return "original";
  return observation.stat.startTime === leader.startTime
    ? "original"
    : "foreign";
};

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
    const identity = processIdentity(member);
    if (identity === "unreadable") {
      outcome = "refused";
      continue;
    }
    if (identity !== "same") continue;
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
): {
  readonly members: TrackedProcess[];
  readonly capped: boolean;
  readonly lineageUnknown: boolean;
} => {
  const members = [...tracked];
  const seen = new Set(tracked.map((member) => member.pid));
  let capped = false;
  let lineageUnknown = false;
  const visit = (pid: number): void => {
    const children = linuxChildPids(pid);
    if (children.unavailable) lineageUnknown = true;
    for (const child of children.pids) {
      if (seen.has(child)) continue;
      if (members.length >= MAX_TRACKED_PROCESSES) {
        capped = true;
        return;
      }
      seen.add(child);
      const observation = readLinuxProcess(child);
      if (observation.kind === "unreadable") {
        lineageUnknown = true;
        continue;
      }
      if (observation.kind !== "present") continue;
      members.push({ pid: child, startTime: observation.stat.startTime });
      visit(child);
    }
  };
  for (const member of tracked) {
    const identity = processIdentity(member);
    if (identity === "unreadable") {
      lineageUnknown = true;
      continue;
    }
    if (identity === "same") visit(member.pid);
  }
  return { members, capped, lineageUnknown };
};

/** Add children observed while a tracked parent is still that process. */
const mergeTrackedDescendants = (current: TrackedTree): TrackedTree => {
  const found = livingDescendants(current.members);
  const seen = new Set(current.members.map((member) => member.pid));
  const added = found.members.filter((member) => !seen.has(member.pid));
  if (added.length === 0 && !found.capped && !found.lineageUnknown)
    return current;
  return {
    members:
      added.length === 0 ? current.members : [...current.members, ...added],
    capped: current.capped || found.capped,
    lineageUnknown: current.lineageUnknown || found.lineageUnknown,
  };
};

/** Other members of this process group. The leader pid is already tracked. */
const linuxGroupMembers = (
  leaderPid: number,
  seen: ReadonlySet<number>,
): {
  readonly members: TrackedProcess[];
  readonly capped: boolean;
  readonly lineageUnknown: boolean;
} => {
  let entries: readonly string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return { members: [], capped: false, lineageUnknown: true };
  }
  const members: TrackedProcess[] = [];
  let capped = false;
  let lineageUnknown = false;
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (seen.has(pid)) continue;
    const observation = readLinuxProcess(pid);
    if (observation.kind === "unreadable") {
      lineageUnknown = true;
      continue;
    }
    if (
      observation.kind !== "present" ||
      observation.stat.processGroupId !== leaderPid
    )
      continue;
    if (seen.size + members.length >= MAX_TRACKED_PROCESSES) {
      capped = true;
      break;
    }
    members.push({ pid, startTime: observation.stat.startTime });
  }
  return { members, capped, lineageUnknown };
};

/**
 * Members of the original group. The leader is read again after the scan.
 * A pid that was reused while `/proc` was being read is a new session, and
 * the members found on that pass are left alone.
 */
const linuxGroupOfOriginalLeader = (
  leader: TrackedProcess | undefined,
  leaderPid: number,
  seen: ReadonlySet<number>,
): {
  readonly members: readonly TrackedProcess[];
  readonly capped: boolean;
  readonly lineageUnknown: boolean;
} => {
  const empty = {
    members: [],
    capped: false,
    lineageUnknown: false,
  } as const;
  const unknown = {
    members: [],
    capped: false,
    lineageUnknown: true,
  } as const;
  const before = originalLinuxGroup(leader);
  if (before === "unreadable") return unknown;
  if (before !== "original") return empty;
  const group = linuxGroupMembers(leaderPid, seen);
  const after = originalLinuxGroup(leader);
  if (after === "unreadable") return unknown;
  if (after !== "original") return empty;
  return group;
};

/**
 * Stop the original tree, descendants born during the grace period, and
 * processes that remain in the leader's group. The group is kept only when
 * the leader pid is still that process, or is still gone, after the scan.
 * Every signal checks the captured start time again so a reused pid is left
 * alone.
 */
const stopLinuxTree = (
  leaderPid: number,
  tracked: readonly TrackedProcess[],
): {
  readonly outcome: StopOutcome;
  readonly members: readonly TrackedProcess[];
  readonly incomplete: boolean;
} => {
  const leader = tracked.find((member) => member.pid === leaderPid);
  const discover = (
    current: readonly TrackedProcess[],
  ): {
    readonly members: readonly TrackedProcess[];
    readonly incomplete: boolean;
  } => {
    const descendants = livingDescendants(current);
    const seen = new Set(descendants.members.map((member) => member.pid));
    const group = linuxGroupOfOriginalLeader(leader, leaderPid, seen);
    return {
      members: [...descendants.members, ...group.members],
      incomplete:
        descendants.capped ||
        descendants.lineageUnknown ||
        group.capped ||
        group.lineageUnknown,
    };
  };
  // Record children before SIGKILL. A detached worker is reparented once
  // its parent dies, and then neither the child list nor the old group sees it.
  const first = discover(tracked);
  const leaderIdentity =
    leader === undefined ? "gone" : processIdentity(leader);
  let outcome: StopOutcome =
    leaderIdentity === "unreadable"
      ? "refused"
      : leaderIdentity === "same"
        ? killPid(-leaderPid, "SIGKILL")
        : "gone";
  outcome = combineStop(outcome, killTrackedProcesses(first.members));
  if (first.incomplete) outcome = "refused";
  const second = discover(first.members);
  outcome = combineStop(outcome, killTrackedProcesses(second.members));
  if (second.incomplete) outcome = "refused";
  return {
    outcome,
    members: second.members,
    incomplete: first.incomplete || second.incomplete,
  };
};

const leaderHasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

/** True when a later SIGKILL may still have a process to stop. */
const survivorsRemain = (leaderPid: number, tracked: TrackedTree): boolean => {
  if (tracked.lineageUnknown || tracked.capped) return true;
  const stillTracked = (member: TrackedProcess): boolean =>
    member.pid !== leaderPid && processIdentity(member) !== "gone";
  if (tracked.members.some(stillTracked)) return true;
  const descendants = livingDescendants(tracked.members);
  if (
    descendants.lineageUnknown ||
    descendants.capped ||
    descendants.members.some(stillTracked)
  )
    return true;
  const leader = tracked.members.find((member) => member.pid === leaderPid);
  const seen = new Set(descendants.members.map((member) => member.pid));
  const group = linuxGroupOfOriginalLeader(leader, leaderPid, seen);
  return (
    group.lineageUnknown ||
    group.capped ||
    group.members.some((member) => processIdentity(member) !== "gone")
  );
};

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

const unfinishedTransactionOf = (
  pid: number,
  tracked: TrackedTree,
): BoundedStopTransaction | undefined => {
  const observation = readLinuxProcess(pid);
  if (observation.kind === "absent") return undefined;
  if (observation.kind === "unreadable") return { pid };
  if (linuxTaskHasEnded(observation.stat.lifecycle)) return undefined;
  const recorded = tracked.members.find((member) => member.pid === pid);
  if (
    recorded !== undefined &&
    recorded.startTime !== observation.stat.startTime
  )
    return undefined;
  return { pid, startTime: observation.stat.startTime };
};

interface StopRetention {
  readonly unfinishedTransaction?: BoundedStopTransaction;
  readonly unfinishedDescendants?: readonly BoundedStopTransaction[];
  readonly censusIncomplete?: true;
}

/**
 * The leader has exited and a pipe is still open. Record group members whose
 * start times were read on this pass. The leader's child list is gone, so a
 * detached worker that still holds the pipe is outside that group. The census
 * stays incomplete, and those members are not signalled.
 */
const descendantsOfExitedLeader = (
  leaderPid: number,
  leader: TrackedProcess | undefined,
): StopRetention => {
  if (leader === undefined) return { censusIncomplete: true };
  const group = linuxGroupOfOriginalLeader(
    leader,
    leaderPid,
    new Set<number>([leaderPid]),
  );
  const unfinishedDescendants = group.members.map((member) => ({
    pid: member.pid,
    startTime: member.startTime,
  }));
  return {
    ...(unfinishedDescendants.length === 0 ? {} : { unfinishedDescendants }),
    censusIncomplete: true,
  };
};

const retainedStopProcesses = (
  pid: number | undefined,
  tracked: TrackedTree,
  leaderStillOwned: boolean,
): StopRetention => {
  const unfinishedTransaction =
    pid === undefined || !leaderStillOwned
      ? undefined
      : unfinishedTransactionOf(pid, tracked);
  const unfinishedDescendants = tracked.members.flatMap((member) => {
    if (pid !== undefined && member.pid === pid) return [];
    if (processIdentity(member) === "gone") return [];
    return [{ pid: member.pid, startTime: member.startTime }];
  });
  // hidepid=2 hides another user's process as ENOENT. The child handle is
  // still owned until it exits, so that ENOENT is not an exit.
  const leaderHidden =
    leaderStillOwned &&
    pid !== undefined &&
    HOST_PLATFORM.platform === "linux" &&
    readLinuxProcess(pid).kind === "absent";
  return {
    ...(unfinishedTransaction === undefined ? {} : { unfinishedTransaction }),
    ...(unfinishedDescendants.length === 0 ? {} : { unfinishedDescendants }),
    ...(tracked.lineageUnknown || tracked.capped || leaderHidden
      ? { censusIncomplete: true as const }
      : {}),
  };
};

const streamOpen = (stream: NodeJS.ReadableStream | null): boolean =>
  stream !== null &&
  "readableEnded" in stream &&
  stream.readableEnded !== true &&
  "destroyed" in stream &&
  stream.destroyed !== true;

interface BoundedStopSettlement {
  readonly exitCode: string | number | null;
  readonly stopped: "timeout" | undefined;
  readonly signalDelivered: boolean;
  readonly outputAbandoned: boolean;
  readonly unfinishedTransaction?: BoundedStopTransaction;
  readonly unfinishedDescendants?: readonly BoundedStopTransaction[];
  readonly censusIncomplete?: true;
}

const armBoundedStop = (
  child: ChildProcess,
  timeoutMs: number | undefined,
  resolve: (settlement: BoundedStopSettlement) => void,
): {
  readonly leaderClosed: (exitCode: string | number | null) => void;
} => {
  let stopped: "timeout" | undefined;
  let signalDelivered = false;
  let outputAbandoned = false;
  let settled = false;
  let retained: StopRetention = {};
  let leaderAtSpawn: TrackedProcess | undefined;
  if (HOST_PLATFORM.platform === "linux" && child.pid !== undefined) {
    const observation = readLinuxProcess(child.pid);
    if (observation.kind === "present")
      leaderAtSpawn = {
        pid: child.pid,
        startTime: observation.stat.startTime,
      };
  }
  let tracked: TrackedTree = {
    members: [],
    capped: false,
    lineageUnknown: false,
  };
  let deadline: NodeJS.Timeout | undefined;
  let grace: NodeJS.Timeout | undefined;
  let abandon: NodeJS.Timeout | undefined;
  let descendantWatch: NodeJS.Timeout | undefined;
  const finish = (exitCode: string | number | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    clearTimeout(grace);
    clearTimeout(abandon);
    clearInterval(descendantWatch);
    // process.kill returning success only queues the signal. A task in
    // uninterruptible sleep stays alive with SIGKILL pending, so a delivered
    // stop uses the same liveness record as a refused stop.
    const retention =
      stopped === "timeout"
        ? retainedStopProcesses(child.pid, tracked, !leaderHasExited(child))
        : retained;
    resolve({
      exitCode,
      stopped,
      signalDelivered,
      outputAbandoned,
      ...retention,
    });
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
    // An open pipe still belongs to a descendant that can read the archive.
    if (leaderHasExited(child)) {
      if (
        HOST_PLATFORM.platform === "linux" &&
        child.pid !== undefined &&
        (streamOpen(child.stdout) || streamOpen(child.stderr))
      )
        retained = descendantsOfExitedLeader(child.pid, leaderAtSpawn);
      releasePipes();
      return;
    }
    stopped = "timeout";
    if (HOST_PLATFORM.platform === "linux" && child.pid !== undefined)
      tracked = trackedLinuxTree(child.pid);
    if (signalLeader(child, "SIGTERM")) signalDelivered = true;
    if (HOST_PLATFORM.platform === "linux" && child.pid !== undefined) {
      const leaderPid = child.pid;
      const leaderOf = (): TrackedProcess | undefined =>
        tracked.members.find((member) => member.pid === leaderPid);
      const leader = leaderOf();
      if (leader !== undefined && processIdentity(leader) === "gone")
        tracked = {
          members: tracked.members,
          capped: tracked.capped,
          lineageUnknown: true,
        };
      else {
        const watchUntil = performance.now() + DESCENDANT_POLL_MS * 2;
        do {
          tracked = mergeTrackedDescendants(tracked);
          const current = leaderOf();
          if (current === undefined || processIdentity(current) !== "same")
            break;
        } while (performance.now() < watchUntil);
        const watched = leaderOf();
        if (watched !== undefined && processIdentity(watched) === "same") {
          descendantWatch = setInterval(() => {
            if (settled) return;
            const current = leaderOf();
            if (current === undefined || processIdentity(current) !== "same")
              return;
            tracked = mergeTrackedDescendants(tracked);
          }, DESCENDANT_POLL_MS);
          descendantWatch.unref();
        }
      }
    }
    grace = setTimeout(() => {
      if (HOST_PLATFORM.platform === "linux")
        tracked = mergeTrackedDescendants(tracked);
      if (tracked.members.length > 0 && child.pid !== undefined) {
        const stoppedTree = stopLinuxTree(child.pid, tracked.members);
        const lineageUnknown = tracked.lineageUnknown || stoppedTree.incomplete;
        tracked = {
          members: stoppedTree.members,
          capped: tracked.capped,
          lineageUnknown,
        };
        let outcome = stoppedTree.outcome;
        if (tracked.capped || lineageUnknown) outcome = "refused";
        if (outcome === "refused") signalDelivered = false;
        else if (outcome === "stopped") signalDelivered = true;
      } else if (tracked.lineageUnknown || tracked.capped) {
        // The leader was not enrolled, so the tree walk never ran. Its
        // census is still incomplete. SIGKILL can stop the leader, and the
        // undelivered result keeps the staging directory.
        signalLeader(child, "SIGKILL");
        signalDelivered = false;
      } else if (signalLeader(child, "SIGKILL")) signalDelivered = true;
      releasePipes();
    }, STOP_GRACE_MS);
  };
  if (timeoutMs !== undefined && timeoutMs > 0)
    deadline = setTimeout(stop, timeoutMs);
  return {
    leaderClosed(exitCode: string | number | null): void {
      if (settled) return;
      // The leader's pipes can close while a descendant is still running.
      // The grace kill stays armed until that descendant is stopped.
      if (
        stopped === "timeout" &&
        grace !== undefined &&
        HOST_PLATFORM.platform === "linux" &&
        child.pid !== undefined &&
        survivorsRemain(child.pid, tracked)
      )
        return;
      finish(exitCode);
    },
  };
};

/**
 * Drain both streams while retaining bounded head and tail evidence.
 *
 * `timeoutMs` stops the process group when the command leads one, and
 * otherwise stops the command itself. `0` and omission wait
 * for the process to exit. A delay above Node's timer maximum is refused,
 * because Node would schedule it as 1 ms. A caller abort is not a stop, so
 * this helper does not accept one.
 */
const openCallerTerminal = async (
  relay: boolean,
): Promise<OwnedFileHandle<FileHandle> | undefined> => {
  if (!relay) return undefined;
  try {
    return new OwnedFileHandle(await open("/dev/tty", "r+"));
  } catch {
    return undefined;
  }
};

const STTY_TIMEOUT_MS = 5_000;

const runStty = async (
  fd: number,
  args: readonly string[],
): Promise<{ readonly code: number | null; readonly stdout: string }> => {
  try {
    const output = await execFileOutput("/bin/stty", args, {
      stdio: [fd, "pipe", "pipe"],
      timeout: STTY_TIMEOUT_MS,
      stopSignal: "SIGKILL",
      windowsHide: true,
    });
    return { code: 0, stdout: output.stdout.trim() };
  } catch (cause) {
    const stdout = cause instanceof Error ? Reflect.get(cause, "stdout") : "";
    const exit =
      cause instanceof Error ? Reflect.get(cause, "code") : undefined;
    return {
      code: typeof exit === "number" ? exit : null,
      stdout: typeof stdout === "string" ? stdout.trim() : "",
    };
  }
};

const prepareCallerTerminal = async (
  terminal: OwnedFileHandle<FileHandle> | undefined,
): Promise<string | undefined> => {
  if (terminal === undefined || !isatty(terminal.handle.fd)) return undefined;
  const saved = await runStty(terminal.handle.fd, ["-g"]);
  if (saved.code !== 0 || saved.stdout === "") return undefined;
  const applied = await runStty(terminal.handle.fd, [
    "-echo",
    "isig",
    "icanon",
  ]);
  return applied.code === 0 ? saved.stdout : undefined;
};

/** Put a saved `stty -g` value back on an open caller terminal. */
export const restoreTerminalMode = async (
  fd: number,
  saved: string,
): Promise<void> => {
  const restored = await runStty(fd, [saved]);
  if (restored.code !== 0)
    throw new Error("Could not restore the caller terminal");
};

const finishCallerTerminal = async (
  terminal: OwnedFileHandle<FileHandle> | undefined,
  saved: string | undefined,
): Promise<BoundedTerminalClose | undefined> => {
  if (terminal === undefined) return undefined;
  if (saved !== undefined) {
    const restored = await runStty(terminal.handle.fd, [saved]);
    if (restored.code !== 0)
      return {
        handle: terminal,
        cause: new Error("Could not restore the caller terminal"),
        restore: saved,
      };
  }
  try {
    await terminal.close();
    return undefined;
  } catch (cause) {
    return { handle: terminal, cause };
  }
};

export const execFileBoundedOutput = (
  executable: string,
  args: readonly string[],
  options: {
    readonly env: Readonly<NodeJS.ProcessEnv>;
    readonly limit: number;
    readonly timeoutMs?: number;
    /**
     * Stay in the caller's session so a controlling terminal remains.
     * The default starts a new session. That session leads a process group
     * and has no controlling terminal.
     */
    readonly session?: "inherit";
    /**
     * Copy this command's output to the caller's terminal as the bytes
     * arrive. The command's own wrapper reads that terminal. Stdin stays
     * closed here so this process does not put the terminal into raw mode.
     */
    readonly relayTerminal?: boolean;
  },
): Promise<BoundedCommandOutput> => {
  const timeoutMs = acceptedTimeout(options.timeoutMs);
  return new Promise((resolve, reject) => {
    void (async () => {
      try {
        const terminal = await openCallerTerminal(
          options.relayTerminal === true,
        );
        const savedTerminal = await prepareCallerTerminal(terminal);
        let child;
        try {
          child = spawn(executable, [...args], {
            env: options.env,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            detached: boundedCommandDetached(
              HOST_PLATFORM.platform,
              options.session,
            ),
          });
        } catch (cause) {
          const terminalClose = await finishCallerTerminal(
            terminal,
            savedTerminal,
          );
          const code = launcherFailureOf(cause)?.code;
          if (code === undefined) {
            if (terminalClose !== undefined && cause instanceof Error)
              Reflect.set(cause, "terminalClose", terminalClose);
            throw cause;
          }
          resolve({
            exitCode: code,
            stdout: "",
            stderr: "",
            outputTruncated: false,
            ...(terminalClose === undefined ? {} : { terminalClose }),
          });
          return;
        }
        const stdout = new BoundedOutputExcerpt(options.limit);
        const stderr = new BoundedOutputExcerpt(options.limit);
        const showOnTerminal = (chunk: Buffer): void => {
          if (terminal === undefined) return;
          try {
            writeSync(terminal.handle.fd, chunk);
          } catch {
            // The terminal went away. Captured output remains the record.
          }
        };
        child.stdout.on("data", (chunk: Buffer) => {
          stdout.append(chunk);
          showOnTerminal(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr.append(chunk);
          showOnTerminal(chunk);
        });
        let spawnError: NodeJS.ErrnoException | undefined;
        const stop = armBoundedStop(child, timeoutMs, (settlement) => {
          void (async () => {
            const terminalClose = await finishCallerTerminal(
              terminal,
              savedTerminal,
            );
            resolve({
              exitCode: settlement.exitCode,
              stdout: stdout.text,
              stderr: stderr.text,
              outputTruncated:
                stdout.truncated ||
                stderr.truncated ||
                settlement.outputAbandoned,
              ...(settlement.stopped === undefined
                ? {}
                : {
                    stopped: settlement.stopped,
                    signalDelivered: settlement.signalDelivered,
                  }),
              ...(settlement.unfinishedTransaction === undefined
                ? {}
                : { unfinishedTransaction: settlement.unfinishedTransaction }),
              ...(settlement.unfinishedDescendants === undefined
                ? {}
                : { unfinishedDescendants: settlement.unfinishedDescendants }),
              ...(settlement.censusIncomplete === undefined
                ? {}
                : { censusIncomplete: settlement.censusIncomplete }),
              ...(terminalClose === undefined ? {} : { terminalClose }),
            });
          })();
        });
        // child.kill() emits EPERM. That is a refused stop, not a launch failure.
        child.on("error", (error: NodeJS.ErrnoException) => {
          if (error.syscall !== "kill") spawnError = error;
        });
        child.on("close", (code, signal) => {
          stop.leaderClosed(spawnError?.code ?? code ?? signal);
        });
      } catch (cause) {
        reject(cause);
      }
    })();
  });
};
