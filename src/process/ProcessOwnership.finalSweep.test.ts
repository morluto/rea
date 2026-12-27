import { onTestFinished, expect, it, vi } from "vitest";
import {
  cleanupOwnedProcessGroup,
  verifyNoTokenOwnedProcesses,
  type ProcessOwnershipHost,
  type ProcessIdentityObservation,
  type ProcessRunTokenObservation,
  type ProcessTableEntry,
} from "./ProcessOwnership.js";
import { ProcessOwnershipEvidenceOwner } from "./ProcessOwnershipEvidence.js";
import { byPid, processRow } from "./ProcessOwnership.fixture.js";

const initialRows: readonly ProcessTableEntry[] = [
  processRow(100, 1, 100, "capture-root"),
  processRow(101, 100, 100, "capture-child"),
];

const makeHost = (onSignal: (groupId: number) => void) => {
  let liveRows = initialRows;
  const signalGroups: number[] = [];
  const host: ProcessOwnershipHost = {
    platform: "linux",
    listProcesses: async () => liveRows,
    environment: async () => ({}),
    runTokens: async (entries) =>
      byPid(entries, () => ({
        state: "readable" as const,
        runId: "sweep-run",
      })),
    processIdentities: async (entries) => {
      return byPid(entries, ({ pid }): ProcessIdentityObservation => {
        const current = liveRows.find((row) => row.pid === pid);
        if (current === undefined)
          return {
            state: "absent",
            reason: "not-found-in-caller-pid-namespace",
          };
        return {
          state: "readable",
          identity: `start-${pid}`,
          lifecycle: { state: "observed", lifecycle: "non-zombie" },
          relation: {
            state: "observed",
            parentPid: current.parentPid,
            processGroupId: current.processGroupId,
          },
        };
      });
    },
    signalGroup: (groupId) => {
      signalGroups.push(groupId);
      onSignal(groupId);
    },
  };
  return {
    host,
    signalGroups,
    replaceRows: (rows: readonly ProcessTableEntry[]) => {
      liveRows = rows;
    },
    rows: () => liveRows,
  };
};

const ownership = () => ({
  runId: "sweep-run",
  leaderPid: 100,
  processGroupId: 100,
  sweepTokenOwnedProcesses: true as const,
  evidenceOwner: new ProcessOwnershipEvidenceOwner(),
});

const disableApplicationTimer = () => {
  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(() => {
    throw new Error("application timer is unavailable");
  });
  onTestFinished(() => timer.mockRestore());
  return timer;
};

it("waits for native absence after one signal and does not signal again", async () => {
  const fixture = makeHost(() => undefined);
  let seenLiveAfterSignal = false;
  const result = await cleanupOwnedProcessGroup(ownership(), {
    ...fixture.host,
    listProcesses: async () => {
      if (seenLiveAfterSignal) fixture.replaceRows([]);
      if (fixture.signalGroups.length > 0) seenLiveAfterSignal = true;
      return fixture.rows();
    },
  });
  expect(result).toEqual({ cleaned: true, signaled: true });
  expect(fixture.rows()).toEqual([]);
  expect(fixture.signalGroups).toEqual([100]);
});

it("finishes the public cleanup sweep when the application timer is unavailable", async () => {
  const unrelated: ProcessTableEntry = processRow(
    200,
    1,
    200,
    "transient-token-process",
  );
  let signaled = false;
  let postSignalSnapshots = 0;
  let unrelatedTokenReads = 0;
  const fixture = makeHost(() => {
    signaled = true;
    fixture.replaceRows([unrelated]);
  });
  fixture.replaceRows([...initialRows, unrelated]);
  const host: ProcessOwnershipHost = {
    ...fixture.host,
    listProcesses: async () => {
      if (!signaled) return fixture.rows();
      postSignalSnapshots += 1;
      if (postSignalSnapshots === 1) return fixture.rows();
      fixture.replaceRows([]);
      return [];
    },
    runTokens: async (entries) =>
      byPid(entries, ({ pid }): ProcessRunTokenObservation => {
        if (pid === unrelated.pid) {
          if (!signaled) return { state: "readable", runId: undefined };
          unrelatedTokenReads++;
        }
        return { state: "readable", runId: "sweep-run" };
      }),
  };
  const applicationTimer = disableApplicationTimer();
  await expect(cleanupOwnedProcessGroup(ownership(), host)).resolves.toEqual({
    cleaned: true,
    signaled: true,
  });
  expect(unrelatedTokenReads).toBeGreaterThan(0);
  expect(postSignalSnapshots).toBe(2);
  expect(fixture.signalGroups).toEqual([100]);
  expect(applicationTimer).not.toHaveBeenCalled();
});

it.each([
  "EACCES: fixture permission denied",
  "ambiguous_environment_boundary",
])(
  "keeps an unreadable live group member fail-closed when the application timer is unavailable: %s",
  async (diagnostic) => {
    const fixture = makeHost(() => undefined);
    let unreadableReads = 0;
    const host: ProcessOwnershipHost = {
      ...fixture.host,
      runTokens: async (entries) =>
        byPid(entries, ({ pid }): ProcessRunTokenObservation => {
          if (pid !== 101) return { state: "readable", runId: "sweep-run" };
          unreadableReads++;
          return { state: "unavailable", reason: diagnostic };
        }),
    };
    const applicationTimer = disableApplicationTimer();
    await expect(
      cleanupOwnedProcessGroup(ownership(), host),
    ).resolves.toMatchObject({
      cleaned: false,
      reason: expect.stringContaining(
        "process ownership token could not be read",
      ),
    });
    expect(unreadableReads).toBeGreaterThan(1);
    expect(fixture.signalGroups).toEqual([]);
    expect(applicationTimer).not.toHaveBeenCalled();
  },
);

it("retries an ambiguous owned member before signaling its group", async () => {
  const fixture = makeHost(() => fixture.replaceRows([]));
  let memberReads = 0;
  const host: ProcessOwnershipHost = {
    ...fixture.host,
    runTokens: async (entries) =>
      byPid(entries, ({ pid }): ProcessRunTokenObservation =>
        pid === 101 && memberReads++ === 0
          ? { state: "unavailable", reason: "ambiguous_environment_boundary" }
          : { state: "readable", runId: "sweep-run" },
      ),
  };
  await expect(cleanupOwnedProcessGroup(ownership(), host)).resolves.toEqual({
    cleaned: true,
    signaled: true,
  });
  expect(memberReads).toBeGreaterThan(1);
  expect(fixture.signalGroups).toEqual([100]);
});

it("preserves a moved same-generation helper as unresolved through the final deadline", async () => {
  const child = initialRows[1];
  if (child === undefined) throw new Error("fixture child is missing");
  let moved = false;
  const fixture = makeHost(() => {
    moved = true;
    fixture.replaceRows([
      {
        ...child,
        parentPid: 1,
        processGroupId: 777,
      },
    ]);
  });
  const host: ProcessOwnershipHost = {
    ...fixture.host,
    runTokens: async (entries) =>
      byPid(entries, ({ pid }) => ({
        state: "readable" as const,
        runId: pid === 101 && moved ? "foreign-token" : "sweep-run",
      })),
  };

  const result = await cleanupOwnedProcessGroup(ownership(), host);

  expect(result).toMatchObject({
    cleaned: false,
    reason: expect.stringMatching(/ownership token mismatch.*\b101\b/i),
    signaled: true,
    failures: [{ pid: 101, reason: "run-token-mismatch" }],
  });
  expect(fixture.signalGroups).toEqual([100]);
});

it("retries a moved token-owned helper group without signaling a released peer again", async () => {
  const owner = ownership();
  const fixture = makeHost((groupId) => {
    const remaining = fixture
      .rows()
      .filter((row) => row.processGroupId !== groupId);
    fixture.replaceRows(
      groupId === 100
        ? remaining.map((row) =>
            row.pid === 201
              ? { ...row, parentPid: 1, processGroupId: 300 }
              : row,
          )
        : remaining,
    );
  });
  fixture.replaceRows([
    processRow(100, 1, 100, "capture-root"),
    processRow(200, 100, 200, "helper-group-leader"),
    processRow(201, 200, 200, "moving-helper"),
    processRow(202, 200, 200, "released-peer"),
  ]);
  const { host, signalGroups } = fixture;
  const first = await cleanupOwnedProcessGroup(owner, host);
  expect(first).toMatchObject({ cleaned: false });
  expect(signalGroups).toEqual([100, 200]);
  expect(fixture.rows()).toContainEqual(
    expect.objectContaining({ pid: 201, parentPid: 1, processGroupId: 300 }),
  );

  const retry = await cleanupOwnedProcessGroup(owner, host);
  expect(retry).toEqual({ cleaned: true, signaled: true });
  expect(signalGroups).toEqual([100, 200, 300]);
  expect(owner.evidenceOwner.candidates).toEqual([]);
});

it("settles transient token reads without borrowing the application timer", async () => {
  const fixture = makeHost(() => undefined);
  let reads = 0;
  const host: ProcessOwnershipHost = {
    ...fixture.host,
    runTokens: async (entries) => {
      reads += 1;
      return byPid(entries, () =>
        reads === 1
          ? {
              state: "unavailable" as const,
              reason: "environment_errno_EACCES",
            }
          : { state: "readable" as const, runId: undefined },
      );
    },
  };
  const applicationTimer = disableApplicationTimer();
  await expect(verifyNoTokenOwnedProcesses("sweep-run", host)).resolves.toEqual(
    { cleaned: true, signaled: false },
  );
  expect(reads).toBe(2);
  expect(applicationTimer).not.toHaveBeenCalled();
});
