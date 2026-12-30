import { ProcessOwnershipInspectionCancelled } from "./ProcessInspectionCancellation.js";
import { spawn } from "node:child_process";
import { once } from "node:events";

import { expect, it, vi } from "vitest";
import {
  cleanupOwnedProcessGroup,
  verifyNoTokenOwnedProcesses,
  type ProcessIdentityObservation,
  type ProcessOwnershipHost,
  type ProcessTableEntry,
} from "./ProcessOwnership.js";
import {
  createSystemProcessOwnershipHost,
  readProcessOwnershipFacts,
  settleVanishedTokenFacts,
} from "./ProcessOwnershipObservation.js";
import { byPid, processRow } from "./ProcessOwnership.fixture.js";

it.each(["zombie", "absent", "live", "unavailable"] as const)(
  "rechecks native lifetime when a token disappears during cleanup: %s",
  async (lifetimeAfterToken) => {
    const row: ProcessTableEntry = processRow(100, 1, 100, "fixture");
    let tokenRead = false;
    const identity = (): ProcessIdentityObservation => {
      if (tokenRead && lifetimeAfterToken === "absent")
        return { state: "absent", reason: "not-found-in-caller-pid-namespace" };
      if (tokenRead && lifetimeAfterToken === "unavailable")
        return { state: "unavailable", reason: "identity read denied" };
      return {
        state: "readable",
        identity: "same-generation",
        lifecycle: {
          state: "observed",
          lifecycle:
            tokenRead && lifetimeAfterToken === "zombie"
              ? "zombie"
              : "non-zombie",
        },
        relation: { state: "observed", parentPid: 1, processGroupId: 100 },
      };
    };
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      platform: "linux",
      listProcesses: async () => [row],
      environment: async () => ({}),
      runTokens: async (members) => {
        tokenRead = true;
        return byPid(members, () => ({
          state: "readable" as const,
          runId: undefined,
        }));
      },
      processIdentities: async (members) => byPid(members, () => identity()),
      signalGroup,
    };
    const result = await cleanupOwnedProcessGroup(
      { runId: "run", leaderPid: 100, processGroupId: 100 },
      host,
    );
    expect(tokenRead).toBe(true);
    if (lifetimeAfterToken === "zombie" || lifetimeAfterToken === "absent") {
      expect(result).toEqual({ cleaned: true, signaled: false });
    } else {
      expect(result).toMatchObject({
        cleaned: false,
        failures: [
          {
            pid: 100,
            reason:
              lifetimeAfterToken === "live"
                ? "run-token-mismatch"
                : "process-identity-unavailable",
          },
        ],
      });
    }
    expect(signalGroup).not.toHaveBeenCalled();
  },
);

type Lifetime = "live" | "absent" | "unavailable" | "reused" | "reused-zombie";

const nativeLifetime = (
  row: ProcessTableEntry,
  lifetime: Lifetime = "live",
): ProcessIdentityObservation => {
  if (lifetime === "absent")
    return { state: "absent", reason: "not-found-in-caller-pid-namespace" };
  if (lifetime === "unavailable")
    return { state: "unavailable", reason: "native identity denied" };
  return {
    state: "readable",
    identity: lifetime === "live" ? `start:${row.pid}` : "start:replacement",
    lifecycle: {
      state: "observed",
      lifecycle: lifetime === "reused-zombie" ? "zombie" : "non-zombie",
    },
    relation: {
      state: "observed",
      parentPid: row.parentPid,
      processGroupId: row.processGroupId,
    },
  };
};

it.each([
  ["ESRCH", "absent", "absent", 3],
  ["ENOENT", "absent", "absent", 3],
  ["ESRCH", "live", "same-generation", 3],
  ["ESRCH", "reused", "unavailable", 3],
  ["ESRCH", "reused-zombie", "unavailable", 3],
  ["ESRCH", "unavailable", "same-generation", 3],
  ["EACCES", "absent", "same-generation", 2],
  [undefined, "absent", "same-generation", 2],
] as const)(
  "checks native lifetime after a token-open error (%s, %s)",
  async (code, lifetime, state, expectedReads) => {
    const row = processRow(901);
    let reads = 0;
    let readsAtOpen: number | undefined;
    const message =
      code === undefined ? "ESRCH: misleading text" : "opaque failure";
    const host: ProcessOwnershipHost = {
      platform: "linux",
      listProcesses: async () => [row],
      environment: async () => {
        readsAtOpen = reads;
        throw Object.assign(
          new Error(message),
          code === undefined ? {} : { code },
        );
      },
      processIdentities: async (rows) =>
        byPid(rows, () => nativeLifetime(row, ++reads < 3 ? "live" : lifetime)),
      signalGroup: vi.fn(),
    };
    const [fact] = await readProcessOwnershipFacts([row], host);
    expect(readsAtOpen).toBe(1);
    expect(reads).toBe(expectedReads);
    expect(fact?.token).toEqual({
      state: "unavailable",
      reason: message,
      ...(code === undefined ? {} : { code }),
    });
    expect(fact?.state).toBe(state);
    if (state === "absent") {
      expect(fact?.identityAfter).toEqual({
        state: "absent",
        reason: "not-found-in-caller-pid-namespace",
      });
    } else {
      expect(fact?.identityAfter.state).toBe(
        state === "unavailable" ? "unavailable" : "readable",
      );
    }
    expect(host.signalGroup).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "verifies a real child exit between the native identity and follow-up read",
  async () => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1_000)"],
      {
        stdio: "ignore",
      },
    );
    if (child.pid === undefined) throw new Error("fixture child did not start");
    const pid = child.pid;
    const row: ProcessTableEntry = processRow(
      pid,
      process.pid,
      pid,
      process.execPath,
    );
    const systemHost = createSystemProcessOwnershipHost("linux", {});
    let nativeReads = 0;
    let exitArmed = false;
    const host: ProcessOwnershipHost = {
      ...systemHost,
      environment: async () => {
        exitArmed = true;
        throw Object.assign(
          new Error(
            "ESRCH: simulated environ-open race before native process exit",
          ),
          { code: "ESRCH" },
        );
      },
      processIdentities: async (...args) => {
        const observations = await systemHost.processIdentities!(...args);
        nativeReads += 1;
        if (exitArmed) {
          exitArmed = false;
          child.kill("SIGTERM");
          await once(child, "exit");
        }
        return observations;
      },
      signalGroup: vi.fn(),
    };
    try {
      const [fact] = await readProcessOwnershipFacts([row], host);
      expect(nativeReads).toBeGreaterThanOrEqual(3);
      expect(fact?.identityBefore).toMatchObject({
        state: "readable",
        identity: expect.stringMatching(/^linux-starttime:/u),
      });
      expect(fact?.token).toMatchObject({
        state: "unavailable",
        reason: expect.stringContaining("ESRCH"),
      });
      expect(fact?.identityAfter).toEqual({
        state: "absent",
        reason: "not-found-in-caller-pid-namespace",
      });
      expect(fact?.state).toBe("absent");
      expect(host.signalGroup).not.toHaveBeenCalled();
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    }
  },
);

it.each([
  ["absent", 3],
  ["absent", 5],
  ["live", 3],
  ["reused", 3],
  ["reused", 5],
  ["unavailable", 3],
  ["reused-zombie", 3],
] as const)(
  "resolves a token-read exit race after final sweep retry (%s at read %i)",
  async (lastIdentity, transition) => {
    const row = processRow(902, 1, 902, "short-lived-worker");
    let tokenReads = 0;
    let readsAfterLastToken = 0;
    const host: ProcessOwnershipHost = {
      platform: "linux",
      listProcesses: async () => [row], // stale snapshot must never prove exit
      environment: async () => {
        tokenReads += 1;
        throw Object.assign(new Error("ESRCH: open '/proc/902/environ'"), {
          code: "ESRCH",
        });
      },
      processIdentities: async (members) =>
        byPid(members, () =>
          nativeLifetime(
            row,
            tokenReads >= 4 && ++readsAfterLastToken >= transition
              ? lastIdentity
              : "live",
          ),
        ),
      signalGroup: vi.fn(),
    };
    const result = await verifyNoTokenOwnedProcesses("run-token", host);
    expect(tokenReads).toBe(4);
    expect(readsAfterLastToken).toBeLessThanOrEqual(6);
    if (transition === 5) expect(readsAfterLastToken).toBe(5);
    if (lastIdentity === "absent")
      expect(result).toEqual({ cleaned: true, signaled: false });
    else
      expect(result).toMatchObject({
        cleaned: false,
        failures: [
          {
            pid: 902,
            reason: lastIdentity.includes("reused")
              ? "process-identity-unavailable"
              : "environment-unreadable",
          },
        ],
      });
    expect(host.signalGroup).not.toHaveBeenCalled();
  },
);

it.each(["absent", "live", "unavailable", "reused", "reused-zombie"] as const)(
  "corroborates group token-open races without signaling %s",
  async (outcome) => {
    const row: ProcessTableEntry = processRow(910, 1, 910, "fixture");
    let tokenRead = false;
    let postTokenReads = 0;
    let absent = false;
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      platform: "linux",
      listProcesses: async () => (absent ? [] : [row]),
      environment: async () => ({}),
      runTokens: async (members) => {
        tokenRead = true;
        return byPid(members, () => ({
          state: "unavailable" as const,
          reason: "failure details without errno",
          code: "ESRCH",
        }));
      },
      processIdentities: async (members) =>
        byPid(members, () => {
          const lifetime =
            tokenRead && ++postTokenReads >= 3 ? outcome : "live";
          absent = lifetime === "absent";
          return nativeLifetime(row, lifetime);
        }),
      signalGroup,
    };
    const result = await cleanupOwnedProcessGroup(
      { runId: "run", leaderPid: 910, processGroupId: 910 },
      host,
    );
    if (outcome === "absent")
      expect(result).toEqual({ cleaned: true, signaled: false });
    else
      expect(result).toMatchObject({
        cleaned: false,
        failures: [
          {
            pid: 910,
            reason: outcome.startsWith("reused")
              ? "process-identity-unavailable"
              : "environment-unreadable",
          },
        ],
      });
    expect(signalGroup).not.toHaveBeenCalled();
  },
);

it("honors cancellation during token-open exit settlement", async () => {
  const row: ProcessTableEntry = processRow(911, 1, 911, "fixture");
  const identity: ProcessIdentityObservation = {
    state: "readable",
    identity: "generation-911",
    lifecycle: { state: "observed", lifecycle: "non-zombie" },
  };
  const controller = new AbortController();
  const reason = new Error("cancelled");
  const host: ProcessOwnershipHost = {
    platform: "linux",
    listProcesses: async () => [row],
    environment: async () => ({}),
    signalGroup: vi.fn(),
    processIdentities: async () => {
      controller.abort(reason);
      return new Map([[row.pid, identity]]);
    },
  };
  const failure: unknown = await settleVanishedTokenFacts(
    [
      {
        process: row,
        state: "same-generation",
        identityBefore: identity,
        identityAfter: identity,
        token: { state: "unavailable", reason: "vanished", code: "ESRCH" },
      },
    ],
    host,
    { deadline: undefined },
    controller.signal,
  ).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ProcessOwnershipInspectionCancelled);
  if (!(failure instanceof ProcessOwnershipInspectionCancelled)) throw failure;
  expect(failure.reason).toBe(reason);
});

it("does not signal a stale group after its last member exits during revalidation", async () => {
  const row: ProcessTableEntry = processRow(912, 1, 912, "fixture");
  let tokenReads = 0;
  let laterReads = 0;
  let absent = false;
  const signalGroup = vi.fn();
  const host: ProcessOwnershipHost = {
    platform: "linux",
    listProcesses: async () => (absent ? [] : [row]),
    environment: async () => ({}),
    runTokens: async (members) => {
      tokenReads += 1;
      return byPid(members, () =>
        tokenReads === 1
          ? { state: "readable" as const, runId: "run" }
          : {
              state: "unavailable" as const,
              reason: "failure details without errno",
              code: "ESRCH",
            },
      );
    },
    processIdentities: async (members) =>
      byPid(members, () => {
        absent = tokenReads >= 2 && ++laterReads >= 3;
        return nativeLifetime(row, absent ? "absent" : "live");
      }),
    signalGroup,
  };
  expect(
    await cleanupOwnedProcessGroup(
      { runId: "run", leaderPid: 912, processGroupId: 912 },
      host,
    ),
  ).toEqual({ cleaned: true, signaled: false });
  expect(tokenReads).toBe(3);
  expect(signalGroup).not.toHaveBeenCalled();
});

it("revalidates a group after its observed launcher exits and a child appears", async () => {
  const launcher: ProcessTableEntry = processRow(920, 1, 920, "launcher");
  const child: ProcessTableEntry = processRow(921, 1, 920, "child");
  let exited = false;
  let signaled = false;
  const host: ProcessOwnershipHost = {
    platform: "linux",
    listProcesses: async () => (signaled ? [] : exited ? [child] : [launcher]),
    environment: async (pid) => {
      if (pid === launcher.pid) {
        exited = true;
        throw Object.assign(new Error("opaque exit"), { code: "ESRCH" });
      }
      return { REA_PROCESS_RUN_ID: "run" };
    },
    processIdentities: async (rows) =>
      byPid(rows, ({ pid }) =>
        pid === launcher.pid
          ? nativeLifetime(launcher, exited ? "absent" : "live")
          : pid === child.pid
            ? nativeLifetime(child)
            : nativeLifetime(launcher, "absent"),
      ),
    signalGroup: vi.fn(() => {
      signaled = true;
    }),
  };
  expect(
    await cleanupOwnedProcessGroup(
      { runId: "run", leaderPid: 920, processGroupId: 920 },
      host,
    ),
  ).toEqual({ cleaned: true, signaled: true });
  expect(host.signalGroup).toHaveBeenCalledWith(920, "SIGKILL");
});

it("refreshes a group when its last member exits during revalidation and a child appears", async () => {
  const launcher: ProcessTableEntry = processRow(940, 1, 940, "launcher");
  const child: ProcessTableEntry = processRow(941, 940, 940, "child");
  let planningTokenRead = false;
  let phase: "planning" | "snapshot" | "after-snapshot" = "planning";
  let refreshFoundChild = false;
  const signalGroup = vi.fn();
  const host: ProcessOwnershipHost = {
    platform: "linux",
    listProcesses: async () => {
      if (phase === "after-snapshot") {
        refreshFoundChild = true;
        return [child];
      }
      if (planningTokenRead && phase === "planning") phase = "snapshot";
      return [launcher];
    },
    environment: async (pid) => {
      if (pid === launcher.pid && phase === "snapshot") {
        phase = "after-snapshot";
        throw Object.assign(new Error("opaque exit"), { code: "ESRCH" });
      }
      if (pid === launcher.pid) planningTokenRead = true;
      return { REA_PROCESS_RUN_ID: "run" };
    },
    processIdentities: async (rows) =>
      byPid(rows, ({ pid }) =>
        pid === launcher.pid
          ? nativeLifetime(
              launcher,
              phase === "after-snapshot" ? "absent" : "live",
            )
          : pid === child.pid
            ? nativeLifetime(child)
            : nativeLifetime(launcher, "absent"),
      ),
    signalGroup,
  };
  expect(
    await cleanupOwnedProcessGroup(
      { runId: "run", leaderPid: 940, processGroupId: 940 },
      host,
    ),
  ).toEqual({ cleaned: true, signaled: true });
  expect(refreshFoundChild).toBe(true);
  expect(signalGroup).toHaveBeenCalledWith(940, "SIGKILL");
});
