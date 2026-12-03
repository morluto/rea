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
    cleanup: async () => mismatchCleanup(),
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
  });
  expect(requestStop).toHaveBeenCalledWith("SIGTERM");
  expect(requestStop).not.toHaveBeenCalledWith("SIGKILL");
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

itLinux("stops a real tree whose leader dropped its run token from environ", async () => {
  const launched = await spawnOwnedProviderProcess({
    command: "/usr/bin/env",
    arguments: ["-u", "REA_PROCESS_RUN_ID", "sleep", "30"],
    runId: `rea-13153-${randomUUID()}`,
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
  expect(() => process.kill(leaderPid, 0)).toThrow("ESRCH");
});
