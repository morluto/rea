import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cleanupOwnedProcessGroup,
  type ProcessIdentityObservation,
  type ProcessOwnershipHost,
} from "../../../src/process/ProcessOwnership.js";
import { ProcessOwnershipEvidenceOwner } from "../../../src/process/ProcessOwnershipEvidence.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
} from "../../../src/process/ProviderProcess.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  expectProcessRunning,
  waitForPosixProcessStopped,
} from "../../support/process/observePosixProcess.js";
import { waitForTestPidFile } from "../../support/process/pidFile.js";

const leftovers: number[] = [];
afterEach(() => {
  for (const pid of leftovers.splice(0))
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
});

const launch = async (script: string, sweepTokenOwnedProcesses: boolean) => {
  const root = await createTestTempDirectory("rea-launch-group-");
  const child = join(root, "child.pid");
  const started = await spawnOwnedProviderProcess({
    command: "/bin/sh",
    arguments: ["-c", script, "launcher", child],
    runId: randomUUID(),
    expectedCommand: null,
    sweepTokenOwnedProcesses,
  });
  const leaderPid = started.ownership.leaderPid;
  leftovers.push(leaderPid);
  const childPid = await waitForTestPidFile(child, 10_000);
  leftovers.push(childPid);
  const supervisor = new ProviderProcessSupervisor({
    process: started.process,
    ownsProcessLifetime: true,
    ownership: started.ownership,
    cleanup: () => cleanupOwnedProcessGroup(started.ownership),
  });
  return { supervisor, leaderPid, childPid };
};

const CLEARED_CHILD = 'env -i /bin/sleep 60 & printf %s "$!" > "$1"; ';

describe.skipIf(process.platform === "win32")(
  "a launched group whose environment lost the run token",
  () => {
    it.each([false, true])(
      "stops every member while the launcher is alive, sweep: %s",
      async (sweep) => {
        const { supervisor, leaderPid, childPid } = await launch(
          `${CLEARED_CHILD}exec env -i /bin/sleep 60`,
          sweep,
        );
        await expect(supervisor.stop()).resolves.toEqual({
          status: "verified-cleanup",
        });
        await waitForPosixProcessStopped(leaderPid);
        await waitForPosixProcessStopped(childPid);
      },
    );

    it("leaves the group alone when a member carries another run's token", async () => {
      const { supervisor, leaderPid, childPid } = await launch(
        'env -i REA_PROCESS_RUN_ID=other /bin/sleep 60 & printf %s "$!" > "$1"; exec env -i /bin/sleep 60',
        false,
      );
      await expect(supervisor.stop()).resolves.toMatchObject({
        status: "incomplete",
        reason: `process ownership token mismatch for PID(s): ${String(childPid)}`,
      });
      await expectProcessRunning(leaderPid);
      await expectProcessRunning(childPid);
    });

    it("does not claim a member once the launcher has exited", async () => {
      const { supervisor, childPid } = await launch(CLEARED_CHILD, false);
      await expect(supervisor.waitForExit(5_000)).resolves.toBe(true);
      await expect(supervisor.stop()).resolves.toMatchObject({
        status: "incomplete",
        reason: expect.stringContaining(String(childPid)),
      });
      await expectProcessRunning(childPid);
    });
  },
);

describe("launch-group ownership scope", () => {
  const groups = new Map([
    [100, 100],
    [101, 100],
    [102, 102],
  ]);
  const adapter = (members: readonly number[]) => {
    const live = new Set(members);
    const signalGroup = vi.fn((group: number) => {
      for (const pid of live) if (groups.get(pid) === group) live.delete(pid);
    });
    const relation = (pid: number) => ({
      parentPid: pid === 100 ? 1 : 100,
      processGroupId: groups.get(pid) ?? pid,
    });
    const host: ProcessOwnershipHost = {
      listProcesses: async () =>
        [...live].map((pid) => ({
          pid,
          ...relation(pid),
          state: "S",
          command: "fixture",
        })),
      environment: async () => ({}),
      processIdentities: async (processes) =>
        new Map(
          processes.map(({ pid }): [number, ProcessIdentityObservation] => [
            pid,
            live.has(pid)
              ? {
                  state: "readable",
                  identity: `start-${String(pid)}`,
                  relation: { state: "observed", ...relation(pid) },
                }
              : { state: "absent", reason: "not-in-snapshot" },
          ]),
        ),
      signalGroup,
    };
    return { host, signalGroup };
  };
  const cleanup = (members: readonly number[], held: boolean) => {
    const { host, signalGroup } = adapter(members);
    return cleanupOwnedProcessGroup(
      {
        runId: "run-token",
        leaderPid: 100,
        processGroupId: 100,
        evidenceOwner: new ProcessOwnershipEvidenceOwner(),
        launchGroupHeld: () => held,
      },
      host,
    ).then((result) => ({ result, signaled: signalGroup.mock.calls }));
  };

  it("covers only the launched group, and only while it is held", async () => {
    expect(await cleanup([100, 101], true)).toEqual({
      result: { cleaned: true, signaled: true },
      signaled: [[100, "SIGKILL"]],
    });
    expect(await cleanup([100, 101], false)).toMatchObject({
      result: { cleaned: false },
      signaled: [],
    });
    expect(await cleanup([100, 101, 102], true)).toMatchObject({
      result: {
        cleaned: false,
        failures: [
          { pid: 102, reason: "run-token-mismatch", tokenAbsent: true },
        ],
      },
      signaled: [],
    });
  });
});
