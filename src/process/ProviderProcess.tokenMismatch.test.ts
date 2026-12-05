import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { ProcessOwnershipEvidenceOwner } from "./ProcessOwnershipEvidence.js";
import {
  cleanupOwnedProcessGroup,
  type OwnedProcessGroup,
  type ProcessCleanupResult,
} from "./ProcessOwnership.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
} from "./ProviderProcess.js";
import { processGroupHasStopped } from "../../tests/support/process/observePosixProcess.js";

/** A launcher child whose exit the supervisor observes only when the test says so. */
const fakeChild = () => {
  const child = Object.assign(new EventEmitter(), {
    pid: 910,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => false),
  });
  return {
    child,
    exit() {
      child.emit("exit", 0, null);
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0, null);
    },
  };
};

const ownership = (): OwnedProcessGroup => ({
  runId: "run-13153",
  leaderPid: 910,
  processGroupId: 910,
  expectedParentPid: process.pid,
  evidenceOwner: new ProcessOwnershipEvidenceOwner(),
});

const mismatchCleanup = (): ProcessCleanupResult => ({
  cleaned: false,
  reason: "process ownership token mismatch for PID(s): 910",
  failures: [{ pid: 910, reason: "run-token-mismatch" }],
});

/** Cleanup stub that replays one result per call, then repeats the last. */
const scriptedCleanup = (results: readonly ProcessCleanupResult[]) => {
  let calls = 0;
  return async (): Promise<ProcessCleanupResult> => {
    const result = results[Math.min(calls, results.length - 1)];
    calls += 1;
    if (result === undefined) throw new Error("scripted cleanup ran dry");
    return result;
  };
};

const mismatchFor = (pids: readonly number[]): ProcessCleanupResult => ({
  cleaned: false,
  reason: `process ownership token mismatch for PID(s): ${pids.join(", ")}`,
  failures: pids.map((pid) => ({
    pid,
    reason: "run-token-mismatch" as const,
  })),
});

const cleanCleanup: ProcessCleanupResult = {
  cleaned: true,
  signaled: false,
};

it("signals the directly owned group when token-verified cleanup fails on token mismatches alone", async () => {
  const launcher = fakeChild();
  const requestStop = vi.fn((signal: NodeJS.Signals) => {
    if (signal === "SIGTERM") setImmediate(() => launcher.exit());
    return true;
  });
  const supervisor = new ProviderProcessSupervisor({
    process: launcher.child,
    ownsProcessLifetime: true,
    ownership: ownership(),
    requestStop,
    // The first cleanup sees the mismatched leader; the re-check after the
    // group signal sees an empty group, as the real cleanup does.
    cleanup: scriptedCleanup([mismatchCleanup(), cleanCleanup]),
  });
  onTestFinished(() => supervisor.dispose());
  const result = await supervisor.stop({
    terminationGraceMs: 500,
    killGraceMs: 500,
  });
  expect(result).toEqual({
    status: "terminated",
    tokenMismatchFallback: {
      processGroupId: 910,
      mismatchedPids: [910],
    },
    // The fallback stop keeps the real per-member ledger that
    // token-verified cleanup refused, instead of dropping it once the
    // tree is verified gone.
    cleanupResult: mismatchCleanup(),
  });
  expect(requestStop).toHaveBeenCalledWith("SIGTERM");
  expect(requestStop).not.toHaveBeenCalledWith("SIGKILL");
});

it("reports incomplete when a same-group helper survives the leader's exit, and allows retry", async () => {
  const launcher = fakeChild();
  const requestStop = vi.fn((signal: NodeJS.Signals) => {
    if (signal === "SIGTERM") setImmediate(() => launcher.exit());
    return true;
  });
  const supervisor = new ProviderProcessSupervisor({
    process: launcher.child,
    ownsProcessLifetime: true,
    ownership: ownership(),
    requestStop,
    // The helper (911) shares the leader's group: the first cleanup sees
    // both members mismatched, the re-check after the leader's exit still
    // sees the helper, and only a later re-check sees an empty group.
    cleanup: scriptedCleanup([
      mismatchFor([910, 911]),
      mismatchFor([911]),
      cleanCleanup,
    ]),
  });
  onTestFinished(() => supervisor.dispose());
  const first = await supervisor.stop({
    terminationGraceMs: 500,
    killGraceMs: 500,
  });
  expect(first.status).toBe("incomplete");
  if (first.status !== "incomplete")
    throw new Error("Expected an incomplete stop");
  expect(first.reason).toContain("911");
  expect(first.cleanupResult?.failures?.map(({ pid }) => pid)).toEqual([911]);
  expect(requestStop).toHaveBeenCalledWith("SIGTERM");
  expect(requestStop).not.toHaveBeenCalledWith("SIGKILL");
  // The incomplete stop must not cache success: a retry re-verifies and
  // succeeds once the helper is gone.
  const retried = await supervisor.stop({
    terminationGraceMs: 500,
    killGraceMs: 500,
  });
  expect(retried).toEqual({ status: "verified-cleanup" });
});

it("reports incomplete when a detached descendant survives the group signal, and allows retry", async () => {
  const launcher = fakeChild();
  const requestStop = vi.fn((signal: NodeJS.Signals) => {
    if (signal === "SIGTERM") setImmediate(() => launcher.exit());
    return true;
  });
  const supervisor = new ProviderProcessSupervisor({
    process: launcher.child,
    ownsProcessLifetime: true,
    ownership: ownership(),
    requestStop,
    // The group signal cannot reach a descendant that called setsid, so only
    // the ownership sweep's escaped-group revalidation can report it. The
    // stub models that report: the re-check still sees PID 911 alive in its
    // own group, and a later re-check sees it gone.
    cleanup: scriptedCleanup([
      mismatchFor([910, 911]),
      {
        cleaned: false,
        reason: "process ownership token mismatch for PID(s): 911",
        failures: [
          {
            pid: 911,
            reason: "run-token-mismatch",
            diagnostic: "detached process group 920",
          },
        ],
      },
      cleanCleanup,
    ]),
  });
  onTestFinished(() => supervisor.dispose());
  const first = await supervisor.stop({
    terminationGraceMs: 500,
    killGraceMs: 500,
  });
  expect(first.status).toBe("incomplete");
  if (first.status !== "incomplete")
    throw new Error("Expected an incomplete stop");
  expect(first.reason).toContain("911");
  expect(first.cleanupResult?.failures?.map(({ pid }) => pid)).toEqual([911]);
  const retried = await supervisor.stop({
    terminationGraceMs: 500,
    killGraceMs: 500,
  });
  expect(retried).toEqual({ status: "verified-cleanup" });
});

it("keeps the fail-closed refusal when a failure is not a token mismatch", async () => {
  const launcher = fakeChild();
  const requestStop = vi.fn(() => true);
  const supervisor = new ProviderProcessSupervisor({
    process: launcher.child,
    ownsProcessLifetime: true,
    ownership: ownership(),
    requestStop,
    cleanup: async (): Promise<ProcessCleanupResult> => ({
      cleaned: false,
      reason: "process ownership token could not be read",
      failures: [
        {
          pid: 910,
          reason: "environment-unreadable",
          diagnostic: "environ read denied",
        },
      ],
    }),
  });
  onTestFinished(() => supervisor.dispose());
  const result = await supervisor.stop({
    terminationGraceMs: 10,
    killGraceMs: 10,
  });
  expect(result.status).toBe("incomplete");
  if (result.status !== "incomplete")
    throw new Error("Expected an incomplete stop");
  expect(result.reason).toContain("could not be read");
  expect(requestStop).not.toHaveBeenCalled();
});

it("does not signal the group after the leader already exited", async () => {
  const launcher = fakeChild();
  const requestStop = vi.fn(() => true);
  const supervisor = new ProviderProcessSupervisor({
    process: launcher.child,
    ownsProcessLifetime: true,
    ownership: ownership(),
    requestStop,
    cleanup: async () => mismatchCleanup(),
  });
  onTestFinished(() => supervisor.dispose());
  launcher.exit();
  const result = await supervisor.stop({
    terminationGraceMs: 10,
    killGraceMs: 10,
  });
  expect(result.status).toBe("incomplete");
  expect(requestStop).not.toHaveBeenCalled();
});

const itLinux = it.skipIf(process.platform !== "linux");

itLinux(
  "stops a real tree whose leader dropped its run token from environ",
  async () => {
    const runId = `rea-13153-${randomUUID()}`;
    const launched = await spawnOwnedProviderProcess({
      command: "/usr/bin/env",
      arguments: ["-u", "REA_PROCESS_RUN_ID", "sleep", "30"],
      runId,
      expectedCommand: null,
    });
    const leaderPid = launched.process.pid;
    if (leaderPid === undefined) throw new Error("expected a leader PID");
    const supervisor = new ProviderProcessSupervisor({
      ...launched,
      ownsProcessLifetime: true,
      cleanup: () => cleanupOwnedProcessGroup(launched.ownership),
    });
    onTestFinished(() => {
      supervisor.dispose();
      try {
        process.kill(leaderPid, "SIGKILL");
      } catch {
        // Already dead: the fallback stopped the tree.
      }
    });
    const result = await supervisor.stop({
      terminationGraceMs: 2_000,
      killGraceMs: 2_000,
    });
    expect(result.status).toBe("terminated");
    if (result.status !== "terminated")
      throw new Error(`Expected a terminated stop, got ${result.status}`);
    expect(result.tokenMismatchFallback).toEqual({
      processGroupId: leaderPid,
      mismatchedPids: [leaderPid],
    });
    // Leader exit alone does not prove the tree is gone: assert the whole
    // group stopped, not just the leader. (A whole-table token sweep is not
    // the assertion here: it fails closed on any live process with an
    // unreadable environ, including unrelated processes in a shared host.)
    expect(await processGroupHasStopped(leaderPid)).toBe(true);
  },
);
