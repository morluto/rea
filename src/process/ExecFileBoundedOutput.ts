import { type ChildProcess, spawn } from "node:child_process";
import { constants, readdirSync, readFileSync, writeSync } from "node:fs";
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
const DESCENDANT_POLL_MS = 25;
const PIPE_SETTLE_MS = 250;
const MAX_TRACKED_PROCESSES = 256;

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
  readonly outputTruncated: boolean;
  readonly stopped?: "timeout";
  readonly signalDelivered?: boolean;
  readonly unfinishedTransaction?: BoundedStopTransaction;
  readonly unfinishedDescendants?: readonly BoundedStopTransaction[];
  readonly censusIncomplete?: true;
  readonly terminalClose?: BoundedTerminalClose;
}

export interface BoundedTerminalClose {
  readonly handle: OwnedFileHandle<FileHandle>;
  readonly cause: unknown;
  readonly restore?: string;
}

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

export const linuxTaskHasEnded = (
  lifecycle: LinuxProcessStat["lifecycle"],
): boolean => lifecycle === "zombie" || lifecycle === "dead";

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
  readonly unavailable: boolean;
}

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
          readdirSync(`/proc/${pid}/task/${task}`);
          unavailable = true;
        } catch {}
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

const killPid = (pid: number, signalName: NodeJS.Signals): StopOutcome => {
  try {
    process.kill(pid, signalName);
    return "stopped";
  } catch (cause) {
    return killErrno(cause) === "ESRCH" ? "gone" : "refused";
  }
};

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
    } catch {}
  try {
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

const openCallerTerminal = async (
  relay: boolean,
): Promise<OwnedFileHandle<FileHandle> | undefined> => {
  if (!relay) return undefined;
  try {
    return new OwnedFileHandle(
      await open("/dev/tty", constants.O_RDWR | constants.O_NONBLOCK),
    );
  } catch {
    return undefined;
  }
};

const STTY_TIMEOUT_MS = 5_000;
const TERMINAL_RELAY_BYTES = 64 * 1024;
const TERMINAL_RETRY_MS = 20;

export const queueTerminalOutput = (
  write: (chunk: Buffer) => number,
): {
  push(chunk: Buffer): void;
  close(): void;
} => {
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };
  const schedule = () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      flush();
    }, TERMINAL_RETRY_MS);
    timer.unref();
  };
  const flush = () => {
    while (pending.length > 0) {
      const chunk = pending[0];
      if (chunk === undefined || chunk.length === 0) {
        pending.shift();
        continue;
      }
      let wrote = 0;
      try {
        wrote = write(chunk);
      } catch (cause) {
        const code =
          cause instanceof Error ? Reflect.get(cause, "code") : undefined;
        if (code === "EAGAIN" || code === "EWOULDBLOCK") {
          schedule();
          return;
        }
        pending.length = 0;
        pendingBytes = 0;
        stopTimer();
        return;
      }
      if (wrote <= 0) {
        schedule();
        return;
      }
      pendingBytes -= wrote;
      if (wrote >= chunk.length) pending.shift();
      else pending[0] = chunk.subarray(wrote);
    }
    stopTimer();
  };
  return {
    push(chunk: Buffer) {
      if (chunk.length === 0) return;
      pending.push(chunk);
      pendingBytes += chunk.length;
      while (pendingBytes > TERMINAL_RELAY_BYTES && pending.length > 0) {
        const first = pending[0];
        if (first === undefined) break;
        const excess = pendingBytes - TERMINAL_RELAY_BYTES;
        if (first.length <= excess) {
          pending.shift();
          pendingBytes -= first.length;
          continue;
        }
        pending[0] = first.subarray(excess);
        pendingBytes -= excess;
        break;
      }
      flush();
    },
    close() {
      flush();
      stopTimer();
      pending.length = 0;
      pendingBytes = 0;
    },
  };
};

const terminalRelay = (fd: number) =>
  queueTerminalOutput((chunk) => writeSync(fd, chunk));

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
    readonly session?: "inherit";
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
        const relay =
          terminal === undefined
            ? undefined
            : terminalRelay(terminal.handle.fd);
        const showOnTerminal = (chunk: Buffer): void => {
          relay?.push(chunk);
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
            relay?.close();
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
